// Evaluate every stage with the original 31-band functions. The CSS may
// commute the last integral with a blend. The reference never does so.
import { brotliCompressSync } from 'node:zlib';
import { open,pick } from './engines.mjs';
import { compileSheet,compileSyntax,gamutantPostcss,gamutantVite } from '../dist/compiler/index.mjs';
import { evalSpectral31Js,upsampleSpectral31Js,SPECTRAL_31_ILLUMINANT_IDS } from '../src/modules/spectral-31.mjs';
import { evalCvdSimJs } from '../src/modules/cvd-sim.mjs';
import { evalAdaptJs } from '../src/modules/adapt.mjs';
import { TARGETS,rec2020ReferenceSpace } from './ref/gradient-cases.mjs';
import { SIZE_LIMITS } from '../src/registry.mjs';
import { expandedCounts } from '../src/modules/expanded-counts.mjs';
import postcss from 'postcss';
import Color from 'colorjs.io';

const errors=[];
const check=(ok,s)=>{if(!ok)errors.push(s)};
const lights=[...SPECTRAL_31_ILLUMINANT_IDS,'uv'];
const seed='color-mix(in srgb,#456 clamp(0%,var(--p,45%),100%),#678)';
const dark=seed.replace('#456','#111').replace('#678','#222');
const lamp=(x,l)=>'--gamut-spectral-31('+x+','+l+')';
const cam=x=>'--gamut-cam16-fit('+x+')';
const mix=(a,b,i='',space='srgb-linear')=>'color-mix(in '+space+','+a+' clamp(0%,var(--q'+i+',40%),100%),'+b+')';
const pair=lamp(lamp(seed,'fl11'),'a'), screen=cam(pair);
const blend=mix(lamp(seed,'fl11'),lamp(seed,'a'));
const left=lamp(blend,'d50'),right=lamp(blend.replaceAll('--p,','--p2,').replace('--q','--q2'),'d65');
const fork=cam(lamp(mix(left,right,'4','xyz-d65'),'fl2'));
const rule=(x,i=0,pre='')=>cls(i)+'{'+pre+'background:'+x+'}';
const many=(n,f)=>Array.from({length:n},(_,i)=>f(i)).join('');
const cls=i=>i?'.c'+i:'.chip';
const tree=ls=>ls.length===1?lamp(seed,ls[0]):mix(tree(ls.slice(0,ls.length/2)),tree(ls.slice(ls.length/2)),ls.length);
const size=css=>[css.length,brotliCompressSync(css).length,(css.match(/@property/g)??[]).length];
const colors=['background','color','border-color','outline-color','column-rule-color','caret-color','text-emphasis-color','text-decoration-color'];
const offsets=[1,2,3].map(i=>'clamp(-.05,var(--m'+i+',0),.05)').join(',');
const clipped=(x,l)=>cam(lamp(x,l+','+offsets));
const fixed=['srgb','display-p3','a98-rgb','prophoto-rgb','rec2020'];
const palette=[screen,...fixed.map(t=>'--gamut-fit-screen('+pair+','+t+')'),
  '--gamut-ciede2000-fit('+pair+')','--gamut-minde-3d('+pair+')'];
const roles=xs=>'.chip{'+xs.map((s,i)=>'--role'+i+':'+s+';').join('')+'background:var(--role0)}';
const sources={
  dark:rule(cam(lamp(dark,'fl2,clamp(-.05,var(--m,0),.05)'))),
  fork:rule(fork),
  clipped:rule(clipped('#222','fl11')),palette:roles(palette),
  lit:rule(cam(lamp(blend,'d50'))),four:rule(cam(tree(lights.slice(0,4)))),eight:rule(cam(tree(lights))),
  adapt:rule(cam('--gamut-adapt('+blend+')')),
  observer:rule(cam('--gamut-cvd-sim('+blend+',var(--gamut-protan),.7)')),
  ray:rule(cam(lamp(seed,'fl2,clamp(-.05,var(--m,0),.05)'))),
  parameters:many(64,i=>rule(screen,i,'--p:'+i+'%;')),
  named:many(64,i=>rule(screen.replace('--p','--p'+i),i)),
  roles:'.chip{'+many(64,i=>'--role'+i+':'+screen+';')+'background:var(--role63)}',
  paint:'.chip{'+colors.map(p=>p+':'+screen).join(';')+'}',
};
const sheets={};
for(const [k,source] of Object.entries(sources)){
  const {css,syntax}=compileSheet(source);
  const bytes=size(css);
  console.log(k,bytes);
  check(!syntax.refused.length && bytes.every((x,i)=>x<=SIZE_LIMITS.branches[k][i]),'budget '+k+' '+bytes);
  if(['parameters','named','roles','paint'].includes(k)){
    const n=k==='paint'?8:64;
    check(syntax.calls===n*3 && syntax.deduped===3*(n-1),'accounting '+k);
  }
  sheets[k]=css;
}
const authored=Object.values(sources).join(''),from='controls.css';
for(const n of [4,16,256]){
  const {css}=compileSheet(many(n,i=>rule(screen.replace('--p','--p'+i),i)));
  check(size(css)[2]===3 && css.includes(',.'+'c'+(n-1)+'{'),'indexed family '+n);
}
for(const xs of [palette,palette.slice().reverse(),[screen,palette.at(-1)]]){
  const {css}=compileSheet(roles(xs));
  check((css.match(/calc\(r\*/g)??[]).length===3,'repeated matrix');
}
const syntax=compileSyntax(authored,{from,staticFold:true});
const vite=await gamutantVite({}).transform(authored,from);
const plugin=await postcss([gamutantPostcss({})]).process(authored,{from});
check(vite?.code===syntax.css && plugin.css===syntax.css,'plugin parity');
const escape=compileSheet(sources.lit,{staticFold:false});
check(escape.css.length>30000 && !escape.syntax.folded,'staticFold escape');
for(const b of [blend.replace('srgb-linear','oklab'),blend.replace(',40%',''),
  blend.replace('#456','#f00'),blend.replace('a))','a) 30%)'),
  blend.replace('clamp(0%,var(--q,40%),100%)','var(--q,50%)')]){
  const x=compileSheet(rule(cam(lamp(b,'d50'))));
  check(x.css.length>5000 && !x.syntax.refused.length,'missing range guard '+b);
}
const unsupported=rule(cam(lamp(blend.replace('a))','a),red)'),'d50')));
const refusal=compileSheet(unsupported);
check(refusal.syntax.refused.length===1 && refusal.css===unsupported,'partial rewrite after refusal');
for(const [a,b] of [['srgb-linear','xyz-d65'],['srgb-linear','xyz']]){
  const x=compileSheet(rule(cam(blend.replace(a,b))));
  check(x.css.length<1050 && !x.syntax.refused.length,'missing affine space '+b);
}
const textInput=rule('--gamut-contrast-color('+blend+',none,#532,#396,#f00,#456,#fff,#000)');
const text=compileSheet(textInput);
check(text.css===rule('#fff') && text.syntax.folded===1,'text decision '+text.css.length);
const alt=rule(screen.replace('--p','--p1'),1),initial=rule(screen.replace('--p','--p0'));
for (const src of [initial+'.chip{color:blue}'+alt,initial+alt.replace('45%','32%'),
  initial+alt.replace('background','border-color'),initial+alt.replace('}', '!important}'),
  '@media screen{'+initial+alt+'}',initial+alt.replace('.c1','.c1:invalid'),
  initial+alt.replace('background','--gamut-target:srgb;background'),
  initial+alt.replace('background','margin:0;background')])
  check(!compileSheet(src).css.includes('.chip,.c1'),'unsafe combination '+src);

const zero=[0,0,0],clamp=t=>Math.min(1,Math.max(0,t));
const rgb=p=>p==='foo'?zero:new Color('#678').mix(new Color('#456'),clamp((p??45)/100),{space:'srgb'}).to('srgb-linear').coords;
const light=(x,l,m={})=>evalSpectral31Js(upsampleSpectral31Js(x,m),{illuminant:l}).lin;
const adapt=x=>new Color('xyz-d65',evalAdaptJs(new Color('srgb-linear',x).to('xyz-d65').coords)).to('srgb-linear').coords;
const blendRef=(x,y,q)=>x.map((v,i)=>y[i]+clamp((q??40)/100)*(v-y[i]));
const ref=(p,a='fl11',b='a',q)=>blendRef(light(rgb(p),a),light(rgb(p),b),q);
const refTree=(ls,v)=>ls.length===1?light(rgb(v.p),ls[0]):
  blendRef(refTree(ls.slice(0,ls.length/2),v),refTree(ls.slice(ls.length/2),v),v['q'+ls.length]);
const pairs=[];
for(const a of lights)for(const b of lights)if(a!==b)for(const c of lights){
  const input=mix(lamp(seed,a),lamp(seed,b));
  const expression=cam(lamp(input,c));
  const r=compileSheet(rule(expression));
  check(!r.syntax.refused.length && r.css.length<=1160 && (r.css.match(/@property/g)??[]).length===4,
    'unmerged '+[a,b,c]+' '+r.css.length);
  pairs.push({expression,eval:v=>light(ref(v.p,a,b,v.q),c)});
}
check(pairs.length===448,'lighting coverage');
const controls=['0','clamp(0,var(--m#,0),.05)','clamp(-.05,var(--m#,0),0)','clamp(-.05,var(--m#,0),.05)'];
const rays=[];
const certified={d65:['100','200','300'],a:['100'],d50:['100','200','300'],fl2:['100','200','300'],
  fl11:['100','020','120','002'],'led-b1':['100'],'sodium-hps':['100'],uv:['200','010','210']};
for(const l of lights)for(let i=1;i<64;i++){
  const code=[i%4,(i>>2)%4,i>>4],pass=certified[l].includes(code.join(''));
  const offsets=code.map((n,j)=>controls[n].replace('#',j+1)).join(',');
  const {css,syntax}=compileSheet(rule(cam(lamp(seed,l+','+offsets))));
  // A full projection now fits below the former 15 kB proxy. Check
  // the actual four UCS responses and every active offset instead.
  const {decls,rows,expand}=expandedCounts(postcss.parse(css),'.chip');
  const calls=rows.reduce((n,r)=>n+(expand(decls.get(r.n)).match(/\blog\(/g)??[]).length,0);
  const inputs=code.every((n,j)=>!n || css.includes('var(--m'+(j+1)+','));
  check(!syntax.refused.length && inputs && (pass ? css.length<3500 && calls===0 : calls===4),'cone guard '+l+code);
  if(pass)rays.push({l,code,css});
}
check(rays.length===19,'direction coverage');
console.log(pairs.length,'lighting trees,',rays.length,'of',lights.length*63,'control domains');

const encode=x=>clamp(x<=.0031308?12.92*x:1.055*x**(1/2.4)-.055);
const samples=[{},{p:0,q:100},{p:100,q:0},{p:35,q:77},{p:110,q:-25},{p:'foo'},{q:'foo'}];
const shifts=Array.from({length:8},(_,i)=>Object.fromEntries([1,2,3].map(j=>['m'+j,i>>(j-1)&1?.05:-.05])));
shifts.push({},{m1:.007,m2:-.029,m3:.041},{m1:'foo'},{m2:'r'},{m3:'foo'});
const both=p=>light(light(rgb(p),'fl11'),'a');
const styles=v=>Object.entries(v).map(([k,x])=>'--'+k+':'+x+(/^[pq]/.test(k)&&typeof x==='number'?'%':'')).join(';');
for(const e of process.argv.includes('--node')?[]:pick()){
  const {browser,page}=await open(e);
  try{
    const rec=await rec2020ReferenceSpace(page);
    const stats={};
    function compare(name,target,s,linear,want,v){
      const c=new Color((linear??s).replace(/^color\(rec2020 /,'color('+rec+' ')).to('srgb-linear');
      const diff=f=>255*Math.max(...(want??zero).map((x,i)=>Math.abs(f(x)-f(c.coords[i]))));
      const a=diff(x=>x),b=diff(encode),m=stats[name]??={n:0,linear:0,encoded:0,failed:0};
      m.n++;m.linear=Math.max(m.linear,a);m.encoded=Math.max(m.encoded,b);
      if(!(a<=.12 && b<=.5 && c.alpha===(want?1:0) && (!want||s.startsWith('color('+target+' ')))){
        if(m.failed++<5)errors.push([e[0],name,target,JSON.stringify(v),s,want,a,b].join(' '));
      }
    }
    async function batch(name,css,rows,expected,n=1){
      // Read the ProPhoto toe through the engine which encoded it (Q45).
      const read=css.replace(/background:(var\(--gamut-out_[\w-]+\))/g,
        'background:$1;color:color(from $1 srgb-linear r g b)');
      await page.setContent('<!doctype html><style>'+read+'</style><main>'+
        many(n,i=>'<i class="'+cls(i).slice(1)+'"></i>')+'</main>');
      const actual=await page.evaluate(({targets,inputs})=>{
        const root=document.querySelector('main'),all=[...root.children].map(el=>getComputedStyle(el));
        return targets.flatMap(t=>inputs.flatMap((s,j)=>{
          root.style.cssText='--gamut-target:'+t+';'+s;
          return all.map((cs,i)=>[t,j,i,cs.backgroundColor,t==='prophoto-rgb'?cs.color:null]);
        }));
      },{targets:TARGETS,inputs:rows.map(styles)});
      for(const [t,j,i,s,linear] of actual)compare(name,t,s,linear,expected(rows[j],i),[rows[j],i]);
    }
    for(let i=0;i<pairs.length;i+=16){
      const group=pairs.slice(i,i+16);
      const {css}=compileSheet(group.map((t,j)=>rule(t.expression,j)).join(''));
      await batch('lit',css,samples,(v,j)=>v.q==='foo'?zero:group[j].eval(v),group.length);
    }
    for(const [name,n] of [['four',4],['eight',8]]){
      const vars=samples.map(({p,q})=>({p:p??45,q2:q??40,q4:23,q8:71}));
      vars.push({q2:100,q4:0,q8:35},{q4:'foo'});
      await batch(name,sheets[name],vars,v=>[v.q2,v.q4].includes('foo')?null:refTree(lights.slice(0,n),v));
    }
    for(const name of ['adapt','observer'])await batch(name,sheets[name],samples,v=>{
      if(v.q==='foo')return null;
      const x=ref(v.p,undefined,undefined,v.q);
      return name==='adapt'?adapt(x):evalCvdSimJs(x,'protan',.7);
    });
    await batch('fork',sheets.fork,[{},{q:12,q2:30,q4:85,p:94,p2:55},{p:'foo'},{p2:'foo'},
      {q2:'foo'},{q4:'foo'},{q:0,q2:100,q4:0},{q:100,q2:0,q4:100}],v=>{
      const side=(p,q,l)=>q==='foo'?zero:light(ref(p,'fl11','a',q),l);
      return v.q4==='foo'?zero:light(blendRef(side(v.p,v.q,'d50'),side(v.p2,v.q2,'d65'),v.q4),'fl2');
    });
    for(const {l,code,css} of rays){
      const vars=[0,35,100,'foo'].flatMap(p=>shifts.map(m=>({...m,p})));
      await batch('shifts',css,vars,v=>{
        const m=code.map((k,j)=>{
          const x=+(v['m'+(j+1)]??0);
          return k===0?0:Math.min(k===2?0:.05,Math.max(k===1?0:-.05,x));
        });
        return m.some(Number.isNaN)?zero:light(rgb(v.p),l,{m1:m[0],m2:m[1],m3:m[2]});
      });
    }
    const crossing=[...shifts,...Array.from({length:51},(_,i)=>
      ({m1:i/500-.05,m2:(i*7%51)/500-.05,m3:(i*17%51)/500-.05}))];
    for(const l of ['fl2','d65','d50']){
      const {css}=compileSheet(rule(cam(lamp(dark,l+',clamp(-.05,var(--m,0),.05)'))));
      check(css.length<3300,'lost dark mix proof '+l);
      await batch('dark',css,[0,7,35,77,100,'foo'].flatMap(p=>
        [-.05,-.04,-.023,-.001,0,.015,.045,.05,'foo'].map(m=>({p,m}))),v=>{
        if(v.m==='foo')return zero;
        const x=v.p==='foo'?zero:new Color('#222').mix(new Color('#111'),v.p/100,{space:'srgb'}).to('srgb-linear').coords;
        return light(x,l,{m1:v.m});
      });
    }
    for(const x of ['#222','#123','#234','#fdfdfd','#fefefe']){
      const input=new Color(x).to('srgb-linear').coords;
      for(const l of lights){
        const {css}=compileSheet(rule(clipped(x,l)));
        if(css.length>3500){
          check(x!=='#222' && x!=='#fdfdfd','missed clipped seed '+x+l);
          continue;
        }
        await batch(x,css,crossing,v=>Object.values(v).some(x=>!Number.isFinite(x))?zero:
          light(input,l,v));
      }
    }
    for(const xs of [palette,palette.slice().reverse(),[screen,palette.at(-1)]]){
      const {css}=compileSheet(roles(xs));
      await page.setContent('<!doctype html><style>'+css+'</style><i class="chip"></i>');
      const rows=await page.evaluate(({targets,inputs,n})=>{
        const el=document.querySelector('i'),c=getComputedStyle(el);
        return targets.flatMap(t=>inputs.flatMap((s,j)=>{
          el.style.cssText='--gamut-target:'+t+';'+s;
          return Array.from({length:n},(_,k)=>[t,j,k,c.getPropertyValue('--role'+k).trim()]);
        }));
      },{targets:TARGETS,inputs:samples.map(styles),n:xs.length});
      for(const [t,j,k,s] of rows){
        const i=palette.indexOf(xs[k]);
        compare('palette',i===0?t:fixed[i-1]??'srgb-linear',s,null,both(samples[j].p),[t,j,k]);
      }
    }
    const slow=compileSheet(textInput,{staticFold:false}).css;
    await page.setContent('<!doctype html><style>'+slow+text.css.replace('.chip','.fast')+'</style><main><i class="chip"></i><b class="fast"></b></main>');
    const choices=await page.evaluate(rows=>rows.map(s=>{
      document.querySelector('main').style.cssText=s;
      return ['i','b'].map(q=>getComputedStyle(document.querySelector(q)).backgroundColor);
    }),samples.map(styles));
    for(const row of choices)check(row.every(c=>new Color(c).to('srgb').coords.every(x=>Math.abs(x-1)<.00001)),'text '+e[0]+' '+row);
    const numbered=Object.fromEntries(Array.from({length:64},(_,i)=>['p'+i,100-i]));
    await batch('named',sheets.named,[numbered,{}, {p3:'foo',p33:0}],(v,i)=>both(v['p'+i]),64);
    await batch('parameters',sheets.parameters,[{p:90}],(_,i)=>both(i),64);
    for(const name of ['parameters','named','roles','paint']){
      await page.setContent('<!doctype html><style>'+sheets[name]+'</style><i class="chip c2 c63"></i>');
      const rows=await page.evaluate(({name,colors})=>{
        const el=document.querySelector('i'),s=getComputedStyle(el);
        return ['--p0:70%;--p2:20%;--p63:37%', '--p:23%;--p63:foo;--role0:red', ''].map((css,j)=>{
          el.style.cssText=css;
          const out=[s.backgroundColor];
          if(name==='roles')for(let k=j===1?1:0;k<64;k++)out.push(s.getPropertyValue('--role'+k).trim());
          if(name==='paint')for(const prop of colors.slice(1))out.push(s.getPropertyValue(prop==='border-color'?'border-top-color':prop));
          return out;
        });
      },{name,colors});
      rows.forEach((row,j)=>{
        const p=(name==='named'?[37,'foo',45]:name==='parameters'?[63,23,63]:[45,23,45])[j];
        for(const s of row)compare(name,'srgb',s,null,both(p),j);
      });
    }
    console.log(e[0],JSON.stringify(stats));
  }finally{await browser.close();}
}
if(errors.length){console.error(errors.slice(0,50).join('\n'),errors.length,'errors');process.exitCode=1;}

