// One consumer bundle with all seven classes. Omit the control declarations
// entirely on the compiled side, then change inherited and local inputs.
import { readFileSync } from 'node:fs';
import { brotliCompressSync } from 'node:zlib';
import { pick, open } from './engines.mjs';
import { compileSheet } from '../dist/compiler/sheet.mjs';
import { SIZE_LIMITS } from '../src/registry.mjs';

const bundleCss = readFileSync(new URL('../dist/all.css', import.meta.url), 'utf8');
const specialize = {pipe:['tint','fit-srgb'], adapt:['a','d75'], 'cvd-sim':'protan',
  daltonize:'deutan', 'contrast-color':2, 'color-layers':2, 'color-mix':[37,null]};
const controls = {
  pipe:'--gamut-op-1:var(--gamut-op-tint);--gamut-op-2:var(--gamut-op-fit-srgb)',
  adapt:'--gamut-from:var(--gamut-a);--gamut-to:var(--gamut-d75)',
  'cvd-sim':'--gamut-cvd:var(--gamut-protan)',
  daltonize:'--gamut-cvd:var(--gamut-deutan)',
  'color-mix':'--gamut-pct-1:37',
};
const parts = Object.keys(specialize);
const html = parts.map(k=>'<i class="gamut-'+k+'"></i>').join('');
const original = compileSheet('',{bundleCss,html}).css;
const fixed = compileSheet('',{bundleCss,html,specialize}).css;
const size = css => [Buffer.byteLength(css),brotliCompressSync(css).length,(css.match(/@property/g)??[]).length];
const budget = SIZE_LIMITS.specialized;
const [raw,brotli,registers] = size(fixed);
let failed = false;
function check(ok, msg) {
  if (!ok) failed = true;
  console.log((ok ? 'PASS ' : 'FAIL ') + msg);
}
check(raw <= budget.raw && brotli <= budget.brotli && registers <= budget.registers,
  'raw bytes, Brotli 11 bytes and registrations ' + size(original) + ' to ' + size(fixed));
const reference = original.replaceAll('.gamut-', '.live-').replaceAll('--gamut--','--live--')
  .replaceAll('--gamut-out','--live-out').replaceAll('--gamut-text','--live-text');
const rules = parts.map(k => {
  const output = k === 'contrast-color' ? 'text' : 'out';
  return '.live-'+k+'{background-color:var(--live-'+output+');'+(controls[k]??'')+'}'+
    '.gamut-'+k+'{background-color:var(--gamut-'+output+')}';
}).join('');
const pageHtml = '<!doctype html><style>'+reference+fixed+rules+
  'i{--gamut-bg:var(--gamut-in);--gamut-1:var(--gamut-in);--gamut-2:#00f8;--gamut-try-1:white;--gamut-try-2:black}</style>'+
  '<main>'+html.replaceAll('gamut-','live-')+html+'</main>';
for (const engine of pick()) {
  const {browser,page} = await open(engine);
  try {
    await page.setContent(pageHtml);
    const samples = await page.evaluate(() => {
      const parent = document.querySelector('main'), nodes = [...parent.children];
      const read = () => nodes.map(n => getComputedStyle(n).backgroundColor);
      parent.style.cssText='--gamut-in:color(display-p3 .91 .33 .17);--gamut-pipe-amount:20%';
      const first = read();
      parent.style.cssText='--gamut-in:#2249;--gamut-severity:.5;--gamut-pipe-amount:67%';
      const second = read();
      for (const n of nodes) n.style.setProperty('--gamut-in','white');
      const local = read();
      for (const n of nodes) n.style.setProperty('--gamut-in','black');
      const dark = read();
      for (const n of nodes) n.style.removeProperty('--gamut-in');
      return [first, second, local, dark, read()];
    });
    const delta = (a,b) => {
      if (a===b) return 0;
      const xyz = s => /^color\(xyz(?:-d65)? /.test(s) && s.slice(s.indexOf(' ')+1,-1).split(/[ /]+/).map(Number);
      const x=xyz(a), y=xyz(b);
      return x && y && x.length===y.length ? 255*Math.max(...x.map((n,i)=>Math.abs(n-y[i]))) : Infinity;
    };
    const bad = parts.filter((_,i) => new Set(samples.map(r=>r[i])).size < 2 ||
      samples[1][i]!==samples[4][i] || samples.some(r=>!(delta(r[i],r[i+parts.length])<=.12)));
    check(!bad.length,engine[0]+' 7 classes on five changes, differing or inert '+JSON.stringify(bad));
    if (bad.length) console.log(samples.map(r=>bad.map(k=>[r[parts.indexOf(k)],r[parts.indexOf(k)+parts.length]])));
  } finally { await browser.close(); }
}
if (failed) process.exitCode=1;
