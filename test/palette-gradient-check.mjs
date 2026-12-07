import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import Color from 'colorjs.io';
import {open,pick,runEngines} from './engines.mjs';
import {compileHermiteLut} from '../build/modules/hermite-lut.mjs';
import {gradientMorphPart,gradientMorphRows} from '../build/modules/list-gradient.mjs';
import {paletteRangeRule} from '../build/modules/palette.mjs';

const knots=[[0,0,-2],[.125,.8,.5],[.25,.8,-1],[.375,.2,0],[.5,.35,2],[.625,.9,1],[.8125,.4,-.8],[1,1,.1]];
function hermite(t){
  const i=knots.findIndex(p=>p[0]>=t);
  if(!i)return knots[0][1];
  const [a,y,m]=knots[i-1],[b,z,n]=knots[i],h=b-a,u=(t-a)/h;
  return (2*u**3-3*u*u+1)*y+(u**3-2*u*u+u)*h*m+(-2*u**3+3*u*u)*z+(u**3-u*u)*h*n;
}
const src=process.argv.includes('--source');
const morphCss=gradientMorphPart().replace('.gradient-morph{','.gamut-gradient-morph{');
const css=(src?paletteRangeRule('.gamut-palette-step'):readFileSync(process.env.SHEET??new URL('../dist/gamutant-all.css',import.meta.url),'utf8'))+'\n'+morphCss;
const phase=Array.from({length:257},(_,i)=>i/256);
assert.equal((compileHermiteLut(knots).match(/cubic-bezier\(/g)??[]).length,7);
assert.ok(!/var\(/.test(gradientMorphPart().split('@keyframes')[1].split('.gradient-morph{')[0]));
if (!process.argv.includes('--node')) await runEngines(pick(),async eng=>{
 const s=await open(eng);
 try{
  await s.page.setContent('<style>'+css+compileHermiteLut(knots)+'@property --gamut-check-hermite{syntax:"<number>";inherits:false;initial-value:-99}</style><section style="--gamut-palette-from:oklab(.3 .1 -.1);--gamut-palette-to:oklab(.8 -.1 .2)"></section><div id="gradient" class="gamut-gradient-morph"></div><b class="gamut-hermite"></b>');
  const got=await s.page.evaluate(phase=>{
    const parent=document.querySelector('section'), gradient=document.querySelector('#gradient'),spline=document.querySelector('b');
    const lists=[3,5,9,50,1,3].map(n=>{
      while(parent.children.length<n){const el=document.createElement('i');el.className='gamut-palette-step';el.style.color='var(--gamut-out)';parent.append(el);}
      while(parent.children.length>n)parent.lastChild.remove();
      return [...parent.children].map(c=>[getComputedStyle(c).color,getComputedStyle(c).animationName]);
    });
    const rows=Array.from({length:65},(_,i)=>{
      gradient.style.setProperty('--gamut-progress',i/64);
      const cs=getComputedStyle(gradient);
      return [cs.getPropertyValue('--gamut-gradient-morph-stops').trim(),cs.backgroundImage];
    });
    const numeric=phase.map(t=>{spline.style.setProperty('--gamut-progress',t); const property='--gamut-check-hermite';spline.style.setProperty(property,'var(--gamut-hermite-out)');return Number(getComputedStyle(spline).getPropertyValue(property))});
    return {lists,rows,numeric};
  },phase);
  const name=eng[0], error=[];
  const countStops=value=>{
    let depth=0, count=1;
    for(const token of value){
      if(token==='(')depth++;
      else if(token===')')depth--;
      else if(token===',' && !depth)count++;
    }
    return count;
  };
  if(!src){
    const transition=await s.page.locator('section').evaluate(parent=>{
      const swatches=()=>[...parent.children].map(el=>getComputedStyle(el).color).join('|');
      const from='--gamut-palette-from',to='--gamut-palette-to';
      parent.style.setProperty('--gamut-in','#2e6490');
      const endpoints=swatches();
      parent.style.removeProperty(to);const onlyFrom=swatches();
      parent.style.removeProperty(from);const material=swatches();
      parent.style.setProperty(to,'oklab(.8 -.1 .2)');const onlyTo=swatches();
      parent.style.setProperty(from,'oklab(.3 .1 -.1)');
      return [endpoints,onlyFrom,material,onlyTo,swatches()];
    });
    if(transition[0]!==transition[4] || transition[0]===transition[2] ||
       transition[1]!==transition[2] || transition[3]!==transition[2])
      error.push('Material and endpoint palette after live edits: '+transition.join(' / '));
    const routes=await s.page.evaluate(()=>{
      const parent=document.createElement('div'), el=document.createElement('i');
      CSS.registerProperty({name:'--test-mapped-stops',syntax:'<color>#',initialValue:'transparent',inherits:false});
      el.className='gamut-fit-gradient'; parent.append(el);document.body.append(parent);
      el.style.cssText='--test-mapped-stops:var(--gamut-gradient-stops);--gamut-gradient-from:oklch(.6 .4 0);--gamut-gradient-to:color(srgb-linear 1.4 -.2 .1);background-image:linear-gradient(in var(--gamut-gradient-space),var(--gamut-gradient-stops))';
      const read=()=>{
        const cs=getComputedStyle(el), stops=cs.getPropertyValue('--gamut-gradient-stops').trim();
        return {stops,colors:cs.getPropertyValue('--test-mapped-stops').trim(),bg:cs.backgroundImage,space:cs.getPropertyValue('--gamut-gradient-space').trim()};
      };
      const result={};
      for(const space of ['oklab','oklch','srgb-linear','lab','lch','xyz-d50','srgb','display-p3','']){
        parent.style.setProperty('--gamut-gradient-interpolation',space);
        result[space]=read();
      }
      el.classList.add('gamut-gradient-ease');
      parent.style.setProperty('--gamut-gradient-interpolation','srgb-linear');
      parent.style.setProperty('--gamut-gradient-ease','ease-in');
      result.ease=read();
      return result;
    });
    for(const [space,row] of Object.entries(routes)){
      const native=space && space!=='ease' && (space==='srgb'?name==='Chrome':space==='display-p3'?name!=='WebKit':true);
      if(!row.bg.startsWith('linear-gradient(') || (native && (!row.stops.includes('1.4') || row.space!==space)) ||
         (!native && countStops(row.stops)!==9))error.push('fit-gradient '+space+': '+JSON.stringify(row).slice(0,190));
      if (!native && space!=='ease') {
        const colors=row.colors.split(/,(?![^()]*\))/), target=space==='display-p3'?'p3':'srgb';
        const refs=['oklch(.6 .4 0)','color(srgb-linear 1.4 -.2 .1)'];
        const worst=Math.max(...[colors[0],colors.at(-1)].flatMap((v,i)=>{
          const got=new Color(v).to(target).coords;
          const expected=new Color(refs[i]).toGamut({space:target,method:'css'}).to(target).coords;
          return got.map((x,c)=>255*Math.abs(x-expected[c]));
        }));
        if(worst>2)error.push('fit-gradient '+(space||'default')+' mapped endpoints differ by '+worst+'/255');
      }
    }
  }
  for(const list of got.lists)for(const [i,[v,anim]] of list.entries()){
    const t=i/Math.max(1,list.length-1),want=[.3+.5*t,.1-.2*t,-.1+.3*t];
    const actual=new Color(v).to('oklab').coords;
    if(anim!=='none'||actual.some((v,i)=>Math.abs(v-want[i])>0.00002))error.push('palette '+list.length+'/'+i+' '+v);
  }
  for(const [r,[list,bg]] of got.rows.entries()){
    const colors=list.match(/(?:rgb|color|oklab)\([^()]+\)|#[\da-f]+/gi)??[];
    if(!bg.startsWith('linear-gradient(')||colors.length!==8||colors.some((c,i)=>new Color(c).deltaEOK(gradientMorphRows[r][i])>.00001))error.push('gradient row '+r+': '+list);
  }
  const worst=Math.max(...phase.map((t,i)=>Math.abs(got.numeric[i]-hermite(t))));
  if(!(worst<=.000246))error.push('Hermite max error '+worst);
  console.log(name+': '+got.lists.reduce((a,l)=>a+l.length,0)+' swatches, 65 eight-color rows, 257 spline values, max '+worst);
  if (process.argv.includes('--timing')) {
    // The public grade bundle and its actual eight-stop background on both
    // paths. Change a batch of progress inputs before forcing style, as a page does.
    const grade=readFileSync(new URL('../dist/gamutant-spectral.css',import.meta.url),'utf8');
    const names=Array.from({length:8},(_,i)=>'--comparison-'+i);
    const singles=names.map((key,k)=>
      '@property '+key+'{syntax:"<color>";inherits:false;initial-value:black}'+
      '@keyframes single'+k+'{'+gradientMorphRows.map((row,i)=>100*i/64+'%{'+key+':'+row[k]+'}').join('')+'}').join('');
    const animations=names.map((_,i)=>'single'+i+' 64s linear calc(-64s * clamp(0,var(--gamut-progress,0),1)) paused both').join(',');
    const css='.eight{animation:'+animations+';background-image:linear-gradient(in oklch,'+names.map(n=>'var('+n+')').join(',')+')}';
    await s.page.setContent('<style>'+grade+singles+css+'</style><section>'+'<i></i>'.repeat(100)+'</section>');
    const costs=await s.page.evaluate(()=>{
      const el=[...document.querySelectorAll('section i')],times=[[],[]];
      let frame=0;
      const sample=()=>{
        el.forEach((node,i)=>node.style.setProperty('--gamut-progress',((frame*13+i*7)%65)/64));
        frame++;
        const start=performance.now();
        for(const node of el)getComputedStyle(node).display;
        return (performance.now()-start)*1000/el.length;
      };
      for(let pass=0;pass<4;pass++)for(const arm of (pass%2?[1,0]:[0,1])){
        el.forEach(node=>node.className=arm?'eight':'gamut-gradient-morph');
        sample();sample();
        for(let i=0;i<5;i++)times[arm].push(sample());
      }
      return times.map(row=>row.sort((a,b)=>a-b)[Math.floor(row.length/2)]);
    });
    console.log(name+': grade bundle, list '+costs[0].toFixed(1)+' µs vs eight animations '+costs[1].toFixed(1)+' µs ('+(costs[1]/costs[0]).toFixed(2)+'×) per element');
  }
  assert.deepEqual(error,[],name);
 } finally {await s.close()}
});
