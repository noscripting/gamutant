import {compileSheet} from '../../dist/compiler/sheet.mjs';
const v='var(--in)';
const spectral=(x,lamp='fl11')=>'--gamut-spectral-31('+x+','+lamp+')';
const adapt=x=>'--gamut-adapt('+x+',var(--gamut-d65),var(--gamut-d50))';
const cvd=(x,t='deutan',n='.75')=>'--gamut-cvd-sim('+x+',var(--gamut-'+t+'),'+n+')';
const stacks=[[spectral,adapt],[spectral,cvd],[spectral,adapt,cvd],[adapt,cvd],
  [x=>spectral(x,'a'),adapt,x=>cvd(x,'tritan','1')],[adapt,adapt,x=>cvd(x,'protan','.2')]];
export function mixedCases() {
  const cases=stacks.map(steps=>{
    const expr=steps.reduce((x,f)=>f(x),v);
    const css=compileSheet('i{background-color:'+expr+'}').css;
    const ref=steps.map((f,j)=>{
      const leg=f(j?'var(--step'+(j-1)+')':v), from='step'+j+'.css';
      // A top-level spectral call uses a different, rounded 31-band
      // solver. Read the signed 12-row reference from a nested call
      // with a dynamic consumer so the compiler must retain its pin.
      if (leg.startsWith('--gamut-spectral-31(')) {
        const nested=compileSheet('i{--discard:--gamut-cvd-sim('+leg+',var(--kind))}',{from}).css;
        const pin=nested.match(/@property (--gamut-out_[\w-]+)/)[1];
        return nested+'i{--step0:var('+pin+')}';
      }
      return compileSheet('i{--step'+j+':'+leg+'}',{from}).css;
    }).join('')+'i{background-color:var(--step'+(steps.length-1)+')}';
    return {expr,css,ref,regs:(css.match(/@property /g)??[]).length};
  });
  const rgb='rgb(10 var(--g,50) 90)';
  const expr=cvd(adapt(spectral(rgb)));
  const css=compileSheet('i{background-color:'+expr+'}').css;
  // The bounded input needs one response matrix and no signed band banks.
  const ref=cases[2].ref.replaceAll('var(--in)',rgb);
  cases.push({expr,css,ref,regs:(css.match(/@property /g)??[]).length});
  return cases;
}
