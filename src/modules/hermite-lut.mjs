// [progress, value, derivative with respect to progress]. Linear Bézier x
// turns each normalized pair of endpoint slopes into a cubic Hermite interval.
export function compileHermiteLut(knots, {name='gamut-hermite', selector='.'+name,
  progress='--gamut-progress', output='--gamut-hermite-out'} = {}) {
  if (!/^[a-z][\w-]*$/i.test(name) || ![progress,output].every(s=>/^--[\w-]+$/.test(s)) ||
    !Array.isArray(knots) || knots.length!==8 || !knots.every((p,i)=>
      Array.isArray(p) && p.length===3 && p.every(Number.isFinite) && (!i || p[0]>knots[i-1][0])) ||
    knots[0][0]!==0 || knots.at(-1)[0]!==1) throw new RangeError('expected eight finite increasing knots from 0 to 1');
  // A CSS animation between equal numbers is constant at every easing. Add a
  // shared linear slope if needed, then subtract it from the resolved value.
  let tilt=0;
  while (knots.slice(1).some(([x,y,m],i)=>{
    const [x0,y0,m0]=knots[i];
    return y+tilt*x===y0+tilt*x0 && (m+tilt!==0 || m0+tilt!==0);
   })){
    tilt=tilt ? tilt*2 : 1;
    if(!Number.isFinite(tilt))throw new RangeError('spline exceeds the numeric range');
  }
  const value='--'+name+'-value', t='clamp(0,var('+progress+',0),1)';
  const frames=knots.map(([x,y,slope],i)=>{
    let easing='';
    if(i<7){
      const [nx,ny,nm]=knots[i+1], dy=(ny+tilt*nx)-(y+tilt*x);
      const scale=dy ? (nx-x)/dy/3 : 0;
      const controls=[1/3,(slope+tilt)*scale,2/3,1-(nm+tilt)*scale];
      if (!Number.isFinite(dy) || !controls.every(Number.isFinite)) throw new RangeError('spline exceeds the numeric range');
      easing=';animation-timing-function:cubic-bezier('+controls.map(v=>+v.toPrecision(12)).join(',')+')';
    }
    return `${100*x}%{${value}:${y+tilt*x}${easing}}`;
  }).join('');
  return `@property ${value}{syntax:"<number>";inherits:false;initial-value:0}
@keyframes ${name}{${frames}}
${selector}{animation:${name} 10000s linear calc(-10000s * ${t}) paused both;${output}:${tilt ? 'calc(var('+value+') - '+tilt+' * '+t+')':'var('+value+')'}}`;
}
