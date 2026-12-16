import {evalPressCmykJs} from '../../src/modules/soft-proof-eval.mjs';
import {compileSheet} from '../../dist/compiler/sheet.mjs';
import {readFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';

export const themes=['fit-screen(light-dark(oklch(.7 .35 150),oklch(.4 .3 260)),display-p3)','apca-text(light-dark(#fff,#0f172a),#1a73e8,60)','wcag-cvd(light-dark(#fff,#000),light-dark(#369,#aaa),4.5,0)','palette-step(light-dark(#245,#fed),.5,none,44)','zcam(light-dark(#a65153,#415288),2)','soft-proof(light-dark(#852,#cc8),.5,2.6)','fit-screen(--gamut-zcam(light-dark(light-dark(#123,#456),#ace),2),srgb)'].map(s=>'--gamut-'+s);
export const liveTheme='--gamut-zcam(light-dark(#a65153,#415288),var(--t))';
export const paths={'--t':[-5,5]};
export const guarded=['soft-proof','palette-step','hct'];
export const bundleCss=p=>readFileSync(new URL('../../dist/parts/'+p+'.css',import.meta.url),'utf8');
export const bind=(p,v={})=>compileSheet('',{bundleCss:bundleCss(p),specialize:{[p]:{...v,fastInside:true}}}).css;
if (process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  const fixtures={};
  const styles=['--gamut-in:color(srgb-linear '+evalPressCmykJs(.23,.4,.2,.35).lin.join(' ')+')',
    '--gamut-in:#6750a4;--gamut-tone:50;--gamut-chroma-scale:.24','--gamut-hct-h:280;--gamut-hct-c:12;--gamut-hct-t:50'];
  for (const [i,p] of guarded.entries()) for (const fast of [0,1]) {
    fixtures[p+fast]={css:fast?bind(p):bundleCss(p),html:'<i class="gamut-'+p+'" style="'+styles[i]+'"></i>',sel:'i',
      props:i?['--gamut-out']:['--gamut-out','--gamut-cmyk-cmy','--gamut-cmyk-k'],phases:['style']};
  }
  for(const [i,s] of [...themes,liveTheme].entries()) for (const fast of [0,1]) {
    const {css}=compileSheet('i{background-color:'+s+'}',fast?{paths}:{staticFold:false});
    fixtures['theme'+i+'-'+fast]={css,html:'<i style="--t:2;color-scheme:dark"></i>',sel:'i',props:['background-color'],phases:['style']};
  }
  console.log(JSON.stringify({fixtures}));
}
