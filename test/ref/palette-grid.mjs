// Same two Material tone grids as the column-paint measurement.
import { pathToFileURL } from 'node:url';
import { compilePaletteGridFont } from '../../dist/compiler/font.mjs';
import { tryStaticFold } from '../../src/modules/static-fold.mjs';
const seeds=Array.from({length:16},(_,i)=>'hsl('+(22.5*i)+' 90% 46%)');
const tones=Array.from({length:16},(_,t)=>5+6*t);
function step(color,t) {
  const literal=tryStaticFold('--gamut-palette-step',{palette:{color,tone:String(t)}});
  return literal.slice(11,-1).split(' ').map(x=>Math.round(+x*255));
}
const table=n=>seeds.flatMap((_,i)=>tones.map(t=>step(seeds[(i+n)%16],t)));
const a=table(0), b=table(3);
const rgb=c=>'rgb('+c.join(' ')+')';

const rows=v=>seeds.map((_,i)=>v.slice(16*i,16*i+16));
export const grid=compilePaletteGridFont(rows(a),{to:rows(b)});
const base='body{margin:0;font-size:12px}main{width:192px;height:192px}i{vertical-align:top;display:inline-block;width:12px;height:12px}div{line-height:0}';
const rules=a.map((x,i)=>'.c'+i+'{background:color-mix(in oklab,'+rgb(x)+','+rgb(b[i])+')}').join('');
const html='<main><div>'+a.map((_,i)=>'<i class=c'+i+'></i>').join('')+'</div></main>';
export const fixtures={
  boxes:{css:base+rules,html,sel:'i',props:['background-color'],phases:['style']},
  columns:{css:base+grid.css,html:'<main>'+grid.markup()+'</main>',sel:'span',props:['font-palette'],phases:['style']},
};
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href)
  console.log(JSON.stringify({fixtures}));
