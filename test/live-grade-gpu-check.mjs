// Screenshot bytes after each live change. Include midtones and fractional
// matrix coefficients as well as permutations and the identity.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {open,pick,runEngines,need} from './engines.mjs';
import {compileLiveGrade} from '../build/modules/live-grade-gpu.mjs';
const {PNG}=need('pngjs');
const source=process.argv.includes('--source');
const compiled=source ? compileLiveGrade() : null;
const svg=source ? compiled.svg : readFileSync(new URL('../dist/filters/grade-live.svg',import.meta.url),'utf8');
const css=source ? '.gamut-grade-live{filter:'+compiled.filter+'}' :
  readFileSync(process.env.SHEET??new URL('../dist/filters/filters.css',import.meta.url),'utf8');
const colors=Array.from({length:256},(_,v)=>[v,(v*73+7)%256,(v*193+13)%256]);
const identity=[[255,0,0],[0,255,0],[0,0,255]], cases=[
  [1,identity],[1,[[0,0,255],[255,0,0],[0,255,0]]],[1,[[85,85,85],[153,102,0],[0,0,255]]],
  [1,[[12,247,73],[193,21,61],[77,81,99]]],[.5,identity],[0,identity],[1,identity]];
const reference=(color,gain,rows)=>rows.map(row=>Math.min(255,Math.round(row.reduce((sum,w,i)=>sum+color[i]*Math.min(255, Math.round(w*gain))/255,0))));
if(!process.argv.includes('--node'))await runEngines(pick(),async eng=>{
  const s=await open(eng,{deviceScaleFactor:1});
  try{
    await s.page.setContent('<style>body{margin:0;background:#000}.gamut-grade-live{display:grid;grid-template-columns:repeat(16,4px);width:64px}i{width:4px;height:4px}.alpha-test{width:16px;height:16px;background:rgb(200 100 50 / 0.5)}'+css+'</style><section>'+svg+
      '<div class="gamut-grade-live">'+colors.map(c=>'<i style="background:rgb('+c.join(' ')+')"></i>').join('')+'</div>'+
      '<div class="gamut-grade-live alpha-test"></div></section>');
    const diffs=[];
    for(const [gain,rows] of cases){
      await s.page.locator('section').evaluate((el,[g,rows])=>{
        el.style.setProperty('--gamut-gain',g);
        rows.forEach((row,i)=>el.style.setProperty('--gamut-grade-row-'+'rgb'[i],'rgb('+row.join(' ')+')'));
      },[gain,rows]);
      const img=PNG.sync.read(await s.page.screenshot({clip:{x:0,y:0,width:64,height:80}}));
      for(const [i,color] of colors.entries()){
        const offset=4*(img.width*(4*Math.floor(i/16)+2)+4*(i%16)+2);
        const got=[...img.data.slice(offset,offset+3)], want=reference(color,gain,rows);
        if(got.some((v,c)=>v!==want[c]))diffs.push({color,gain,rows,got,want});
      }
      // Translucent source (alpha=0.5 over #000) must grade straight RGB and preserve alpha masking (within 1/255 for premultiply rounding).
      const aOff=4*(img.width*72+8);
      const aGot=[...img.data.slice(aOff,aOff+3)];
      const aWant=reference([200,100,50],gain,rows).map(v=>Math.round(v*0.5));
      if(aGot.some((v,c)=>Math.abs(v-aWant[c])>1))diffs.push({alpha:0.5,gain,rows,got:aGot,want:aWant});
    }
    console.log(eng[0],(cases.length*colors.length-diffs.length)+'/'+cases.length*colors.length,'exact (+7 translucent)',JSON.stringify(diffs.slice(0,2)));
    assert.equal(diffs.length,0);
  }finally{await s.close()}
});
