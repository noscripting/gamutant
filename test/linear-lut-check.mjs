// Sample the shipped ramp, both table formats and a row-major table across every bank.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { open, pick, runEngines } from './engines.mjs';
import { compileLinearLut, linearLutPart, linearLutRows } from '../build/modules/linear-lut.mjs';

const rgb = Array.from({length:256}, (_,i)=>[i,(i*37)%256,(255-i*7)&255]);
const wide = rgb.map((_,i)=>[(i%16)/16,((i%33)-16)/8,((i*7%33)-16)/8]);
const grid = Array.from({length:65536}, (_,i)=>[i%256,Math.floor(i/256),(i*13)%256]);
const names = ['rgb-table','wide-table','grid-table','stops-table'];
const tables = [compileLinearLut(rgb,{name:names[0]}),compileLinearLut(wide,{name:names[1],space:'oklab'}),
  compileLinearLut(grid,{name:names[2],width:256}),compileLinearLut([[0,0,0],[255,0,0],[0,0,255]],{name:names[3],positions:[0,12.345,100]})];
assert.doesNotMatch(tables.join(''),/@font-face|@property|color-mix\(|\banimation:/);
assert.doesNotMatch(tables[0],/calc\(/);
assert.equal((tables[2].match(/@keyframes /g)??[]).length,51);
assert.throws(()=>compileLinearLut(rgb,{width:7}));
assert.throws(()=>compileLinearLut([[0,0,0],[1,1,1],[2,2,2]],{positions:[0,12.3456,100]}));
const results = await runEngines(pick(),async eng=>{
  const s = await open(eng);
  try {
    const compiledRamp = linearLutPart().replace('.linear-lut{', '.gamut-linear-lut{');
    await s.page.setContent('<style>'+compiledRamp+'</style>'+linearLutRows.map((_,i)=>'<i class="gamut-linear-lut" style="--gamut-lut-delay:-'+i+'s"></i>').join(''));
    const stops = await s.page.locator('i').evaluateAll(nodes=>nodes.map(n=>getComputedStyle(n).backgroundColor));
    assert.deepEqual(stops,linearLutRows.map(v=>'oklab('+v.join(' ')+')'),'compileLinearLut ramp');
    const cases = [];
    for (const [t,rows] of [rgb,wide].entries()) rows.forEach((row,i)=>cases.push([names[t],'--gamut-lut-delay:-'+i+'s',row,t===1]));
    for (let b=0;b<16;b++) for (const ix of [4096*b,4096*b+1,4096*b+255,4096*b+4095]) {
      cases.push([names[2],'--gamut-lut-x:'+ix%256+';--gamut-lut-y:'+Math.floor(ix/256),grid[ix],false]);
    }
    cases.push([names[3],'--gamut-lut-delay:-12.345s',[255,0,0],false]);
    await s.page.setContent('<style>'+tables.join('\n')+'</style>'+cases.map(([cls,style])=>'<i class="'+cls+'" style="'+style+'"></i>').join(''));
    const values = await s.page.locator('i').evaluateAll(ns=>ns.map(n=>getComputedStyle(n).backgroundColor));
    let max = 0;
    for (const [i,[name,style,row,lab]] of cases.entries()) {
      const source = values[i], match = (lab ? /^oklab\(([^/)]+)\)$/ : /^rgb\(([^/)]+)\)$/).exec(source);
      assert.ok(match,name+' '+style+' returned '+source);
      const actual = match[1].trim().split(/[, ]+/).map(Number), err = Math.max(...actual.map((v,j)=>Math.abs(row[j]-v)));
      assert.ok(err <= (lab ? 4e-12 : 0), name+' '+style+' returned '+actual+' for '+row);
      if (lab) max=Math.max(max,err);
    }
    const result={engine:eng[0]??eng.name,cases:cases.length,wideError:max};
    if(process.argv.includes('--timing')) {
      for(const [name,css] of [[names[0],tables[0]],[names[1],tables[1]]]) {
        await s.page.setContent('<style>'+css+'</style>'+('<i class="'+name+'"></i>').repeat(200));
        result[name+'Us']=await s.page.locator('i').evaluateAll(nodes=>{
          const samples=[];
          for(let step=0;step<25;step++){
            const start=performance.now();
            nodes.forEach((el,i)=>el.style.setProperty('--gamut-lut-delay','-'+((i+step)%256)+'s'));
            for(const el of nodes) getComputedStyle(el).backgroundColor;
            if(step>=5) samples.push((performance.now()-start)*1000/nodes.length);
          }
          return samples.sort((a,b)=>a-b)[10];
        });
      }
    }
    return result;
  } finally {await s.close();}
});
for(const r of results) console.log((r.failure?'FAIL ':'PASS ')+r.engine, r.failure??r);
assert.ok(results.every(r=>!r.failure),'linear table samples');
