// Exercise the distributed markup with each part, its bundle and the entire sheet.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { need, open, pick, runEngines } from './engines.mjs';
import { png } from './vendor/v04-paint.mjs';
import { zcamV4Part } from '../build/modules/zcam-v4.mjs';
import { compileCvdPalette, decode, exactCvdPalette } from '../build/modules/cvd-palette.mjs';
import { compileRetinexAwb, evalRetinexAwbJs } from '../build/modules/retinex-awb.mjs';
import { spectralLookup, spectralBands, spectralLights } from '../build/modules/spectral-upsample.mjs';
import { compileSpatialGma, evalSpatialGmaJs } from '../build/modules/spatial-gma.mjs';
const { PNG } = need('pngjs');
const compiledPart = (part) => {
  if (part === 'zcam') { const z = zcamV4Part(); return { css: z.css, markup: z.wrap('<span style="background:var(--gamut-out)">Color</span>') }; }
  if (part === 'cvd-palette') {
    const p = compileCvdPalette('gamut-cvd-palette', { seedProp: '--gamut--cvdp-seed', bgProp: '--gamut--cvdp-bg', flat: true });
    return { css: `.gamut-cvd-palette{--gamut--cvdp-seed:var(--gamut-seed,#2563eb);--gamut--cvdp-bg:var(--gamut-bg,white)}\n${p.css}`, markup: p.item({ inner: (i) => String(i + 1) }) };
  }
  const compile = part === 'retinex' ? compileRetinexAwb : compileSpatialGma;
  const stem = 'gamut-' + part;
  const { cols, rows, svg, filterCss } = compile(stem);
  return {
    css: `.${stem}-svg{position:absolute;width:0;height:0;pointer-events:none}.${stem}{display:block;width:${cols}px;height:${rows}px;filter:${filterCss};transform:translateZ(0)}`,
    markup: svg + `<div class="${stem}" style="background:linear-gradient(90deg,#704836,#c8b097)"></div>`,
  };
};
const files = { zcam: null, 'cvd-palette': null, retinex: null, 'spatial-gma': null, 'spectral-mix': 'spectral' };
const read = f => readFileSync(new URL('../'+f,import.meta.url),'utf8');
const error = (a,b) => Math.max(...a.map((v,i)=>Math.abs(v-b[i])));
const coords = color => {
  const m = color.match(/^color\((?:srgb(?:-linear)?|xyz(?:-d65)?) ([^/)]+)/);
  assert.ok(m,'expected color coordinates, got '+color);
  return m[1].trim().split(/\s+/).map(Number);
};
// The table reader and the CIE weights are in doubles. Mix the two independent
// reflectance spectra before integration, at two weights on the same element.
const pigments = [[0.2,0.35,0.68],[0.75,0.64,0.25]];
function referenceMix(weight) {
  const coeffs = pigments.map(p=>spectralLookup(p));
  const curve = spectralBands.map(nm=>{
    const t = (nm-550)/150;
    const k = coeffs.map(([a,b,c])=>{
      const x=(a*t+b)*t+c, r=0.5+0.5*x/Math.hypot(1,x);
      return (1-r)**2/(2*r);
    });
    const mean=(k[0]+weight*k[1])/(1+weight);
    return 1/(1+mean+Math.sqrt(mean*(mean+2)));
  });
  return [0,1,2].map(ch=>spectralLights.d65.reduce((sum,xyz,i)=>sum+xyz[ch]*curve[i],0));
}
const measure = async (page,part,markup,sheet,engine) => {
  const set = html=>page.setContent('<!doctype html><style>html,body{margin:0}'+sheet+'</style>'+html);
  if (part === 'retinex' || part === 'spatial-gma') {
    const w = part==='retinex'?24:32, h=32;
    const pixels = Array.from({length:w*h},(_,i)=>[(i%w)*6+20,40+Math.floor(i/w)*4,30+(i%8)*9]);
    const src = png(w,h,Uint8Array.from(pixels.flatMap(c=>[...c,255])));
    await set(markup.slice(0,markup.lastIndexOf('</svg>')+6)+'<img class="gamut-'+part+'" src="'+src+'">');
    await page.locator('img').evaluate(img=>img.decode());
    const got = PNG.sync.read(await page.screenshot({clip:{x:0,y:0,width:w,height:h}}));
    const want = part==='retinex'?evalRetinexAwbJs(pixels):evalSpatialGmaJs(pixels,{engine});
    const max = error(Array.from(got.data),want);
    assert.ok(max <= (part==='retinex'?0:2),part+' max '+max+'/255');
  } else if (part === 'zcam') {
    await set('<section style="--gamut-in:white">'+markup+'</section>');
    const j = await page.locator('.gamut-zcam-hdr-read').evaluate(e=>+getComputedStyle(e).getPropertyValue('--gamut-zcam-j'));
    assert.ok(Math.abs(j-100)<0.1,'D65 white J = '+j);
  } else if (part === 'cvd-palette') {
    const seed = [37,99,235], want=exactCvdPalette(seed.map(v=>decode(v/255)),[1,1,1]).colors;
    await set('<section style="--gamut-seed:rgb(37 99 235);--gamut-bg:white">'+markup+'</section>');
    const colors = await page.locator('[data-cvd-class]').evaluateAll(ns=>ns.map(el=>{
      el.style.outlineColor='color(from currentcolor srgb-linear r g b)';
      return getComputedStyle(el).outlineColor;
    }));
    assert.equal(colors.length,want.length);
    for(const [i,color] of colors.entries()) assert.ok(error(coords(color),want[i])<0.002,'CVD class '+i+': '+color+' for '+want[i]);
  } else {
    for (const grey of [0.25,0.75]) {
      await set('<section style="--gamut-pigment-1:color(display-p3 '+[grey,grey,grey].join(' ')+');--gamut-pigment-2:var(--gamut-pigment-1)">'+markup+'</section>');
      await page.evaluate(async()=>{await document.fonts.ready; document.body.offsetWidth;});
      const color = await page.locator('.gamut-spectral-mix').evaluate(e=>{
        e.style.outlineColor='color(from var(--gamut-out) srgb-linear r g b)';
        return getComputedStyle(e).outlineColor;
      });
      assert.ok(error(coords(color),Array(3).fill(decode(grey)))<0.003,'equal pigment mix '+grey+' returned '+color);
    }
    await set('<section style="--gamut-pigment-1:color(display-p3 '+pigments[0].join(' ')+');--gamut-pigment-2:color(display-p3 '+pigments[1].join(' ')+')">'+markup+'</section>');
    await page.evaluate(async()=>{await document.fonts.ready; document.body.offsetWidth;});
    for(const weight of [1,3]){
      const color=await page.locator('.gamut-spectral-mix').evaluate((el,w)=>{
        document.querySelector('section').style.setProperty('--gamut-weight-2',w);
        el.style.outlineColor='color(from var(--gamut-out) xyz-d65 x y z)';
        return getComputedStyle(el).outlineColor;
      },weight);
      const want=referenceMix(weight);
      assert.ok(error(coords(color),want)<0.012,'weighted pigment '+weight+' returned '+color+' for '+want);
    }
  }
};
const results = await runEngines(pick(),async eng=>{
  const engine = eng[0]??eng.name, s=await open(eng), failures=[];
  try {
    // Run the input through another space so a same-space identity cannot hide a lost sign.
    const signed = await s.page.evaluate(() => ['prophoto-rgb','rec2020'].map(space=>{
      const el=document.createElement('i');
      const origin='color('+space+' calc(-39 / 255) .5 .5)';
      el.style.color='color(from color(from '+origin+' xyz-d65 x y z) '+space+' r g b)';
      document.body.append(el);
      return Number(getComputedStyle(el).color.split(' ')[1]);
    }));
    for(const r of signed) assert.ok(Math.abs(r-(engine==='WebKit'?0:-39/255))<0.00001,engine+' decoded red '+r);
    for(const [part,bundle] of Object.entries(files)){
      if(process.argv.some(a=>a.startsWith('--only='))&&!process.argv.includes('--only='+part)) continue;
      if (!bundle) {
        if (process.env.SHEET) continue;
        const { css: compiledCss, markup } = compiledPart(part);
        try { await measure(s.page, part, markup, compiledCss, engine); }
        catch (e) { failures.push(`${part} compiler: ${e.message}`); }
        continue;
      }
      const markup = `<div class="gamut-${part}"></div>`;
      const paths=process.env.SHEET?[process.env.SHEET]:['parts/'+part+'.css','gamutant-'+bundle+'.css','dist/gamutant-all.css'];
      for(const path of paths) {
        try {await measure(s.page,part,markup,process.env.SHEET?readFileSync(path,'utf8'):read(path),engine);}
        catch(e){failures.push(part+' '+path+': '+e.message);}
      }
    }
  } finally {await s.close();}
  return {engine,failures,parts:Object.keys(files).filter(p=>!process.argv.some(a=>a.startsWith('--only='))||process.argv.includes('--only='+p)).length};
});
for(const r of results) console.log(r.failures?.length||r.failure?'FAIL':'PASS',r.engine,r.failures?.join('\n')||r.failure||r.parts+' companion parts');
assert.ok(results.every(r=>!r.failure&&!r.failures.length));
