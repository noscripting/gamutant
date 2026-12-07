// Fit the inverse to D65 colors of known quadratic reflectances. Validation
// charts and measured pigments never enter the training set.
export function fitSpectralInverse({random, spectrumRgb, invSig, polynomial, mul, gamma}, {hidden=[9,6], steps=40000}={}) {
  const rng=random(74451), samples=new Float64Array(20000*6);
  for(let i=0;i<samples.length;){
    const neutral=rng(), grey=i%36===0;
    const reflectance=[0,1,2].map(()=>.001+.998*(grey?neutral:rng())**2);
    const rgb=spectrumRgb(mul(polynomial,reflectance.map(invSig)));
    if(rgb.some(x=>x<-.02||x>1.02))continue;
    const encoded=rgb.map(gamma);
    samples.set(encoded.map(x=>2*x-1),i);
    samples.set(reflectance.map((r,c)=>gamma(r)-encoded[c]),i+3);
    i+=6;
  }
  const sizes=[3,...hidden,3], epochs=steps;
  const layers=sizes.slice(1).map((n,l)=>{
    const stride=sizes[l]+1, count=n*stride, array=()=>new Float64Array(count);
    return {n,stride, w:array().map(()=>(rng()-.5)*Math.sqrt(8/(stride-1))),gradient:array(),mean:array(),variance:array(),
      value:new Float64Array(n),slope:new Float64Array(n),error:new Float64Array(n)};
  });
  for(let step=1;step<=epochs;step++){
    const batchSize=48;
    for(let b=0;b<batchSize;b++){
      const k=Math.floor(rng()*samples.length/6)*6, input=samples.subarray(k,k+3);
      let x=input;
      for(const [l,layer] of layers.entries()){
        const {w,n,stride,value,slope}=layer;
        for(let j=0;j<n;j++){
          const start=j*stride;let v=w[start+stride-1];
          for(let c=0;c<x.length;c++)v+=w[start+c]*x[c];
          const d=l===layers.length-1?1:1/(1+Math.abs(v));
          value[j]=v*d;slope[j]=d*d;
        }
        x=value;
      }
      for(let j=0;j<3;j++)layers.at(-1).error[j]=x[j]-samples[k+3+j];
      for(let l=layers.length-1;l>=0;l--){
        const {w,n,stride,gradient,slope,error}=layers[l], prev=layers[l-1];
        const source=prev?prev.value:input;
        if(prev)prev.error.fill(0);
        for(let j=0;j<n;j++){
          const start=j*stride, delta=error[j]*slope[j];
          gradient[start+stride-1]+=delta;
          for(let c=0;c<source.length;c++){
            gradient[start+c]+=delta*source[c];
            if(prev)prev.error[c]+=w[start+c]*delta;
          }
        }
      }
    }
    const rate=.003*(.12+.44*(1+Math.cos(step*Math.PI/epochs)));
    const debias=Math.sqrt(1-.999**step)/(1-.9**step);
    for(const {w,gradient,mean,variance} of layers)for(let j=0;j<w.length;j++){
      const g=gradient[j]/batchSize;
      mean[j]=.9*mean[j]+.1*g;variance[j]=.999*variance[j]+.001*g*g;
      w[j]-=rate*debias*mean[j]/(Math.sqrt(variance[j])+1e-8);gradient[j]=0;
    }
  }
  return layers.map(({n,stride,w},i)=>({
    weights:Array.from({length:n},(_,j)=>[...w.slice(j*stride,(j+1)*stride-1)].map(x=>+x.toPrecision(7))),
    bias:Array.from({length:n},(_,j)=>+w[(j+1)*stride-1].toPrecision(7)), activation:i<layers.length-1?'softsign':'linear'
  }));
}
