// The sample grids in path-fold-check and the paired Dynamo manifests
// use the same bounds. No browser launcher here.
// node test/ref/bound-paths.mjs > /tmp/gamutant-paths.json
import { pathToFileURL } from 'node:url';
import { compileSheet } from '../../dist/compiler/sheet.mjs';

export const programs = {
  gcr: ['soft-proof', '#874642,?,2.6', 0, 1],
  tac: ['soft-proof', '#251428,.45,?', 2.2, 3],
  paper: ['soft-proof', '#697482,.5,2.6,0,?,uncoated', 0, 1],
  j: ['zcam', '#a65153,?', -5, 5],
  c: ['zcam', '#a65153,0,?', -4, 4],
  hue: ['zcam', '#a65153,0,0,?', -15, 15],
  p3: ['fit-screen', 'oklch(? .15 35),display-p3', .6, .74],
  hdr: ['hdr-tone', '#fce911,aces,?', 1.1, 2.3],
  paint: ['color-mix', 'paint,#002185,?,#fcd200,50', 50, 95],
};

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const fixtures={};
  function add(key,expr,html,options) {
    const { css }=compileSheet('i{background-color:'+expr+'}',options);
    fixtures[key]={css,html,sel:'i',props:['background-color'],phases:['style']};
  }
  const adapt=(s,a,b)=>'--gamut-adapt('+s+',var(--gamut-'+a+'),var(--gamut-'+b+'))';
  add('adaptchain',adapt(adapt(adapt('var(--in)','d65','d50'),'d50','a'),'a','fl2'),'<i style="--in:#a66b87"></i>');
  for(const [k,[name,args,lo,hi]] of Object.entries(programs)) {
    const expr='--gamut-'+name+'('+args.replace('?','var(--t)')+')';
    const html='<i style="--t:'+(lo+(hi-lo)*(134.371/256))+'"></i>';
    add('path-'+k,expr,html,{paths:{'--t':[lo,hi]}});
    add('live-'+k,expr,html);
  }
  console.log(JSON.stringify({fixtures}));
}
