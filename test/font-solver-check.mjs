// Checks compileFontSolver() (src/modules/font-solver.mjs) in Chrome, WebKit and Firefox: a map from three numbers to a
// color, sampled into one variable font and read back by layout.
// - a 5-point .cube that is no product of its axes, and the soft-proof preset on its 13 fitted knots: on 256 inputs each,
//   --gamut-out on the reading element must be what the font's own arithmetic gives (compileFontSolver().eval, in
//   doubles) within one step of the font's scale;
// - the same after the inputs change, read in the same task with no frame between;
// - a cube over -0.5..1.5 an axis (DOMAIN_MIN, DOMAIN_MAX) with outputs from -2 to 4: negative and HDR numbers in and
//   out, inputs past the domain held at its edge;
// - twelve changes in a row with a read between each, then every output against the last values written; no
//   animation on the page;
// - the cube's font must be the cube: eval against the cube's own trilinear value within one step;
// - the table of an ICC profile (macOS's Generic CMYK, where the file is there);
// - a .cube that is not one (no size, a row short, a domain that is no interval) throws, in Node, and so do knots that
//   are no ascending list from 0 to 1;
// - a map on uneven knots, a different count on each axis; content inside the reader keeps the page's font size (the
//   page here is italic bold 23px serif: a bold page must not widen the advances) and its style, and gets the
//   family the generator was given.
// Prints how far the soft-proof font is from solveSoftProofJs (the table's limit, not the engines') and the cost
// of a distinct input (TIME=0 skips it). A failing case is listed, every one.
// Usage: node test/font-solver-check.mjs   (--engines=Chrome,WebKit,Firefox narrows)
import { existsSync, readFileSync } from 'node:fs';
import { grid, fixtures as gridCases } from './ref/palette-grid.mjs';
import { SIZE_LIMITS } from '../src/registry.mjs';
import { compilePaletteGridFont, compilePaletteLutFont } from '../dist/compiler/font.mjs';
import { pick, open, need } from './engines.mjs';
import { compileFontSolver, FONT_SOLVER_PRESETS, FONT_SOLVER_ND_PRESETS } from '../src/modules/font-solver.mjs';
const CMYK = '/System/Library/ColorSync/Profiles/Generic CMYK Profile.icc';
let seed = 11; const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
const N = 256, fx = (v) => +v.toFixed(5);
const corners = [[0, 0, 0], [1, 1, 1], [1, 0, 0], [0, 1, 0], [0, 0, 1], [0.5, 0.5, 0.5], [0.125, 0.25, 0.375], [0.999, 0.001, 0.5], [1.4, -0.3, 0.5]];
const inputs = [...corners, ...Array.from({ length: N - corners.length }, () => [fx(rnd()), fx(rnd()), fx(rnd())])];
const moved = [...inputs.slice(7), ...inputs.slice(0, 7)];
// a cube whose outputs mix all three inputs, so a font that dropped a region or swapped an axis shows
const cubeFn = ([r, g, b]) => [0.5 + 0.5 * Math.sin(3 * r + 2 * g * b), r * g * b + 0.3 * (1 - r) * b, Math.abs(r - g) * (0.3 + 0.7 * b)];
const cubeText = (n) => { const rows = [`TITLE "check"`, `LUT_3D_SIZE ${n}`];
  for (let b = 0; b < n; b++) for (let g = 0; g < n; g++) for (let r = 0; r < n; r++) rows.push(cubeFn([r, g, b].map((v) => v / (n - 1))).map((v) => v.toFixed(6)).join(' '));
  return rows.join('\n'); };
const wideText = (n) => { const rows = ['DOMAIN_MIN -0.5 -0.5 -0.5', 'DOMAIN_MAX 1.5 1.5 1.5', `LUT_3D_SIZE ${n}`];
  for (let b = 0; b < n; b++) for (let g = 0; g < n; g++) for (let r = 0; r < n; r++) rows.push(cubeFn([r, g, b].map((v) => -0.5 + (2 * v) / (n - 1))).map((v) => v.toFixed(6)).join(' '));
  return rows.join('\n'); };
const skew = (n) => Array.from({ length: n }, (_, i) => +((i / (n - 1)) ** 1.7).toFixed(6));
const wideInputs = [[-0.5, -0.5, -0.5], [1.5, 1.5, 1.5], [-3, 9, 0.5], [1e6, -1e6, 1.25], ...inputs.slice(4).map((c) => c.map((v) => fx(-0.5 + 2 * v)))];
// [label, solver, inputs, the same in another order, the width of its output range]
const solvers = [
  ['cube', compileFontSolver({ cube: cubeText(5), name: 'cube' }), inputs, moved, 1],
  ['soft-proof', compileFontSolver({ preset: 'soft-proof', name: 'proof' }), inputs, moved, 1],
  ['cube over -0.5..1.5', compileFontSolver({ cube: wideText(5), name: 'wide', range: [-2, 4] }), wideInputs, [...wideInputs.slice(7), ...wideInputs.slice(0, 7)], 6],
  ...(existsSync(CMYK) ? [['the Generic CMYK profile', compileFontSolver({ icc: readFileSync(CMYK), name: 'cmyk' }), inputs, moved, 1]] : []),
  // knots that are not evenly spaced, and a different number of them on each axis
  ['a map on uneven knots', compileFontSolver({ map: cubeFn, knots: [skew(9), skew(5).map((t) => 1 - t).reverse(), skew(7)], name: 'skew', font: 'monospace' }), inputs, moved, 1],
];
const bad = [];
// Node: what is not a .cube, or not a table, throws
{ const head = 'LUT_3D_SIZE 2\n', rows = (n) => Array.from({ length: n }, () => '0 0 0').join('\n');
  const wrong = [['no size', rows(8)], ['size 1', 'LUT_3D_SIZE 1\n0 0 0'], ['a row short', head + rows(7)], ['a row of two numbers', head + rows(7) + '\n0 0'], ['a row that is not numbers', head + rows(7) + '\n0 x 0'],
    ['a 1D table', 'LUT_1D_SIZE 2\n' + rows(2)], ['DOMAIN_MIN of two numbers', 'DOMAIN_MIN 0 0\n' + head + rows(8)], ['a domain of no width', 'DOMAIN_MIN 0 0 0\nDOMAIN_MAX 1 0 1\n' + head + rows(8)], ['a domain upside down', 'DOMAIN_MIN 1 1 1\nDOMAIN_MAX 0 0 0\n' + head + rows(8)]];
  const kept = wrong.filter(([, text]) => { try { compileFontSolver({ cube: text }); return true; } catch (e) { return !(e instanceof SyntaxError); } });
  for (const [what] of kept) bad.push(`a .cube with ${what} did not throw a SyntaxError`);
  const opts = [['a range of no width', { map: (p) => p, range: [1, 1] }], ['a domain of no width', { map: (p) => p, domain: [[0, 0, 0], [1, 0, 1]] }], ['size 18', { map: (p) => p, size: 18 }], ['two sources', { map: (p) => p, preset: 'soft-proof' }],
    ['knots that do not start at 0', { map: (p) => p, knots: [[0.1, 1], [0, 1], [0, 1]] }], ['knots out of order', { map: (p) => p, knots: [[0, 0.6, 0.4, 1], [0, 1], [0, 1]] }], ['two knots on one spot', { map: (p) => p, knots: [[0, 0.5, 0.50001, 1], [0, 1], [0, 1]] }],
    ['bytes that are no profile', { icc: new Uint8Array(300) }], ['a profile and a preset', { icc: new Uint8Array(300), preset: 'soft-proof' }],
    ['size and knots that disagree', { map: (p) => p, size: 5, knots: [[0, 1], [0, 1], [0, 1]] }]];
  const keptO = opts.filter(([, o]) => { try { compileFontSolver(o); return true; } catch { return false; } });
  for (const [what] of keptO) bad.push(`compileFontSolver with ${what} did not throw`);
  console.log(`not a table: ${wrong.length - kept.length} of ${wrong.length} bad .cube texts and ${opts.length - keptO.length} of ${opts.length} bad options throw`); }
// Node: the cube's font is the cube
for (const [label, s, list, , span] of [solvers[0], solvers[2]]) { let worst = 0;
  for (const c of list) s.eval(c).forEach((v, k) => { const w = s.map(c)[k], off = Math.abs(v - w); worst = Math.max(worst, off);
    if (off > span / s.scale + 1e-12) bad.push(`${label} ${c}: font arithmetic ${v}, the cube's trilinear value ${w} (channel ${k})`); });
  console.log(`${label}: the font's arithmetic is the cube's trilinear value within ${worst.toExponential(1)} on ${list.length} inputs (a step is ${(span / s.scale).toExponential(1)}: the nodes are rounded to it, then the sum)`); }
{ const [, s] = solvers[1], ref = FONT_SOLVER_PRESETS['soft-proof'], e = inputs.map((c) => Math.max(...s.eval(c).map((v, k) => Math.abs(v - ref(c.map((x) => Math.min(1, Math.max(0, x))))[k]))) * 255);
  console.log(`soft-proof at ${s.size} points: ${s.bytes} B WOFF2, ${(e.reduce((a, b) => a + b, 0) / N).toFixed(2)} of an 8-bit step from the solver on average, ${Math.max(...e).toFixed(1)} at worst (the table's limit)`); }
const html = (s, list) => list.map((c) => `<div class="row" style="--gamut-srgb-r: ${c[0]}; --gamut-srgb-g: ${c[1]}; --gamut-srgb-b: ${c[2]}">${s.markup('<i class="in">x</i>')}</div>`).join('');
const read = (page) => page.evaluate(() => [...document.querySelectorAll('.gamut-font-solver-read')].map((e) => getComputedStyle(e).getPropertyValue('--gamut-out')));
const nums = (t) => t.replace(/^color\(srgb/, '').match(/-?[\d.]+(?:e[-+]?\d+)?/g)?.map(Number) ?? [];
function judge(s, list, got, name, span = 1) {
  let ok = 0, worst = 0;
  list.forEach((c, i) => { const g = nums(got[i]), w = s.eval(c);
    // one step of the scale, and the six digits a color prints
    const off = g.length >= 3 ? Math.max(...w.map((v, k) => Math.abs(v - g[k]))) : Infinity; if (off < Infinity) worst = Math.max(worst, off);
    if (off <= span / s.scale + 1e-5 * span) ok++; else bad.push(`${name} ${c}: --gamut-out ${got[i]}, the font's arithmetic ${w.map((v) => +v.toFixed(5)).join(' ')}`); });
  return { ok, worst };
}
// The four- and five-number presets: two tent fonts of two channels each, read by 1ch and 1ic with no container
//. 256 inputs across the domain,
// each output within a step of the fonts' arithmetic on the coordinates rounded once (Chrome, WebKit) or through 16.16
// (Firefox on macOS); then every input changed and read in the same task.
const nd = Object.keys(FONT_SOLVER_ND_PRESETS).map((preset) => { const s = compileFontSolver({ preset, name: preset }), dom = FONT_SOLVER_ND_PRESETS[preset].domain;
  let q = 11; const r = () => ((q = (q * 16807) % 2147483647) / 2147483647);
  const pts = () => Array.from({ length: 256 }, () => dom[0].map((lo, a) => +(lo + r() * (dom[1][a] - lo)).toFixed(4)));
  return { preset, s, list: pts(), moved: pts() }; });
for (const { preset, s } of nd) console.log(`${preset}: ${s.fonts.length} fonts, ${s.bytes} B WOFF2, ${s.regions} regions, ${s.css.length} B of CSS, ${s.containers} containers`);
const ndNear = (s, p, g, rule) => s.eval(p, rule).every((v, k) => Math.abs(v - g[k]) <= 1.001 * s.steps[k] + 1e-5 * (Math.abs(v) + 1));
// Check the shipped helper against separately painted CSS swatches, with
// two independent palettes on the same page and no runtime initialization.
const { PNG } = need('pngjs');
const paletteA = Array.from({ length: 64 }, (_, i) => [32 + 3*i, 200 - 2*i, 40 + i]);
const paletteB = paletteA.map((_,i) => [203 - 2*i, 54 + i, 227 - 3*i]);
for (const [rows, opts] of [[[]], [Array(257).fill('#112233')], [['bad']], [['color(display-p3 2 0 0)']], [['color(display-p3 1 0 0);color:red']], [[[0,0,256]]],
  [paletteA, { to: paletteB.slice(1) }], [paletteA, { mix: NaN }], [paletteA, { space: 'bad' }], [paletteA, { name: 'a}' }]]) {
  try { compilePaletteLutFont(rows, opts); bad.push('Invalid LUT accepted'); } catch (err) {
    if (!(err instanceof RangeError || err instanceof TypeError)) throw err;
  }
}
const tables = ['oklab','srgb'].map(space => {
  const lut = compilePaletteLutFont(paletteA, { space, to: paletteB });
  const cells = paletteA.map((c,i) =>
    `<i style="background:color-mix(in ${space},rgb(${c.join(' ')}),rgb(${paletteB[i].join(' ')}))"></i>`).join('');
  return { lut, space, cells };
});
const baseTable = compilePaletteLutFont(['#112233', [255,127,0]]);
const large = compilePaletteLutFont(Array(4).fill(paletteA).flat());
if (large.text.length !== 256 || !large.font.length || new Set(large.text).size !== 256) bad.push('Expected 256 glyphs');
for(const [rows,options] of [
  [[],{}], [[[]],{}], [Array(17).fill(['#000000']),{}], [[paletteA],{}],
  [[['#000000'],[]],{}], [[['#000000']],{to:[['#000000','#112233']]}],
  [[['#000000']],{to:null}], [[Array(1)],{}],
]) {
  try { compilePaletteGridFont(rows,options); bad.push('Invalid grid accepted'); }
  catch(e) { if (!(e instanceof RangeError || e instanceof TypeError)) throw e; }
}
if(grid.text.length!==16 || grid.font.length>SIZE_LIMITS.paletteGridFont) bad.push('Grid dimensions or size');
const small=compilePaletteGridFont([['#123456','#234567','#345678'],['#456789','#56789a','#6789ab']]);
async function paletteCheck(page, name) {
  const {boxes,columns}=gridCases;
  await page.setContent('<!doctype html><style>'+boxes.css+columns.css+small.css+'</style>'+
    boxes.html+columns.html+small.markup());
  await page.evaluate(()=>document.fonts.ready);
  const img=PNG.sync.read(await page.screenshot({scale:'css'}));
  const cell=(x,y)=>{
    const i=4*((12*y+6)*img.width+12*x+6);
    return img.data.subarray(i,i+3).toString('hex');
  };
  const expected=Array.from({length:256},(_,i)=>cell(i%16,i>>4));
  const count=expected.filter((v,i)=>v===cell(i%16,16+(i>>4))).length;
  if(count!==256 || new Set(expected).size<180 || cell(0,32)!=='123456' || cell(2,33)!=='6789ab')
    bad.push(name+' grid '+count+' of 256, rectangle '+cell(0,32)+' / '+cell(2,33));
  console.log(name,'grid',count,grid.font.length,'WOFF2 bytes',grid.css.length,'CSS bytes');
  await page.setContent(`<!doctype html><style>
    body{margin:0;font:8px/1 serif}span,div{display:block;height:8px}
    i{display:inline-block;width:8px;height:8px;vertical-align:top}
    ${tables.map(t => t.lut.css).join('')}${baseTable.css}
    </style>${tables.map(t => t.lut.markup()+'<div>'+t.cells+'</div>').join('')}${baseTable.markup()}`);
  await page.evaluate(() => document.fonts.ready);
  const png = PNG.sync.read(await page.screenshot({scale:'css'}));
  const read = (row,i) => {
    const p = ((row*8+4)*png.width+8*i+4)*4;
    return [...png.data.subarray(p,p+3)];
  };
  for (const [j,{ lut, space }] of tables.entries()) {
    const error = Math.max(...paletteA.flatMap((_,i) => read(j*2,i).map((v,k) => Math.abs(v-read(j*2+1,i)[k]))));
    if (error > (space === 'oklab' ? 0 : 1) || /@property|calc\(/.test(lut.css)) bad.push(name+' '+space+' palette '+error);
    console.log(name, space, lut.font.length, 'bytes, max byte error', error);
  }
  const colors=['1 0 0','0 1 0','0 0 1','1 .41 0','.6 1 .1','.18 .74 1','1 0 .7','1 1 0'].map(c=>'color(display-p3 '+c+')');
  const wide=compilePaletteGridFont([colors]);
  const sheets=[15,50,85].map(weight=>compilePaletteGridFont([colors],
    {to:[colors.map(()=>'#336699')],mix:100-weight,space:'oklch'}));
  const all=[wide,...sheets];
  const rows=all.map((table,j)=>table.markup()+'<div>'+colors.map(c=>'<i style="background:'+
    (j ? 'color-mix(in oklch,'+c+' '+[0,15,50,85][j]+'%,#369)' : c)+'"></i>').join('')+'</div>');
  await page.setContent('<!doctype html><style>body{margin:0;font:12px/1 serif}div,i{height:12px}i{vertical-align:top;width:12px;display:inline-block}'+
    all.map(t=>t.css).join('')+'</style>'+rows.join(''));
  await page.evaluate(()=>document.fonts.ready);
  const p3=PNG.sync.read(await page.screenshot({scale:'css'}));
  const diffs=all.map((_,j)=>Math.max(...colors.flatMap((_,i)=>{
    const p=4*((24*j+6)*p3.width+12*i+6);
    return [0,1,2].map(c=>Math.abs(p3.data[p+c]-p3.data[p+c+48*p3.width]));
  })));
  console.log(name,'P3 direct and OKLCH 15/50/85',diffs);
  if(Math.max(...diffs)>1) bad.push(name+' P3 '+diffs);
  if (read(4,0).join() !== '17,34,51' || read(4,1).join() !== '255,127,0') bad.push(name+' base palette');
}

import { LUT_FORMULAS } from '../src/modules/lut.mjs';
async function checkFilmCurves(page,name){
  for(const id of ['cine','kodak']){
    const s=compileFontSolver({preset:'lut-'+id,name:id});
    let seed=123689;
    const points=Array.from({length:1000},()=>[0,1,2].map(()=>((seed=seed*16807%2147483647)/2147483647)));
    await page.setContent('<style>'+s.css+'</style>'+html(s,[[0,0,0]]));
    const actual=await page.evaluate(async({points,family})=>{
      await document.fonts.load('1000px '+family,'0A水');
      const e=document.querySelector('.row'),r=e.querySelector('.gamut-font-solver-read');
      return points.map(rgb=>{
        e.style.cssText=rgb.map((x,k)=>'--gamut-srgb-'+'rgb'[k]+':'+x).join(';');
        return getComputedStyle(r).getPropertyValue('--gamut-out');
      });
    },{points,family:s.family});
    const err=points.map((p,i)=>Math.max(...LUT_FORMULAS[id](p).map((v,k)=>255*Math.abs(nums(actual[i])[k]-v)))).sort((a,b)=>a-b);
    console.log(name,id,s.bytes,'B',s.regions,'regions, p95, peak per 255',err[949],err[999]);
    if(!(err.every(v=>v<=.5) && s.regions<=110 && s.bytes<=1200))bad.push(name+' '+id+' sparse curve');
  }
}
const filmicSolver = compileFontSolver({preset:'lut-filmic',name:'filmic'});
if (filmicSolver.bytes>8192 || filmicSolver.regions>48 || filmicSolver.size!==17) bad.push('filmic size');
async function checkPrime(page,name) {
  const grid=Array.from({length:256},(_,i)=>[(i*53%257)/480+.1,.37,.21]);
  for(const [preset,face] of [['lut-filmic','filmic'],['soft-proof','proof']]){
    const s=compileFontSolver({preset,name:face,prime:true});
    const plain=face==='filmic'?filmicSolver:solvers[1][1];
    if(plain.css.includes('html::before') || !s.css.startsWith(plain.css) || s.bytes!==plain.bytes)
      bad.push(name+' '+preset+' priming changed the face');
    await page.setContent('<!doctype html><style>'+s.css+'</style><main></main>');
    const ready=await page.evaluate(async ()=>{
      void document.body.offsetHeight;
      await document.fonts.ready;
      return [...document.fonts].some(f=>f.status==='loaded');
    });
    if(!ready)bad.push(name+' '+preset+' missing face before insertion');
    await page.evaluate(body=>{document.querySelector('main').innerHTML=body},html(s,grid));
    judge(s,grid,await read(page),name+' primed '+preset);
    await page.evaluate(()=>document.querySelectorAll('.row').forEach(row=>{
      row.style.setProperty('--gamut-srgb-r',Number(row.style.getPropertyValue('--gamut-srgb-r'))+.21);
    }));
    judge(s,grid.map(([r,g,b])=>[r+.21,g,b]),await read(page),name+' primed change '+preset);
    console.log(name,preset,'256 primed swatches read twice, loaded before insertion',ready);
  }
}
async function checkFilmic(page,name) {
  let state=4321;
  const points=Array.from({length:1000},()=>[0,1,2].map(()=>((state=state*16807%2147483647)/2147483647)));
  const s=filmicSolver;
  await page.setContent('<style>'+s.css+'</style>'+html(s,[[0,0,0]]));
  const got=await page.evaluate(async points=>{
    await document.fonts.load('1000px gamut-filmic','0A水');
    const el=document.querySelector('.row'), out=el.querySelector('.gamut-font-solver-read');
    return points.map(rgb=>{
      rgb.forEach((x,i)=>el.style.setProperty('--gamut-srgb-'+'rgb'[i],x));
      return getComputedStyle(out).getPropertyValue('--gamut-out');
    });
  },points);
  const errors=points.map((rgb,i)=>Math.max(...rgb.map((x,j)=>{
    const aces=x=>1.055*((x*(2.51*x+.03))/(x*(2.43*x+.59)+.14))**(1/2.4)-.055;
    const k=Math.floor(x*16), w=x*16-k;
    const y=(k?aces(k/16):0)*(1-w)+aces((k+1)/16)*w;
    return 255*Math.abs(nums(got[i])[j]-y);
  }))).sort((a,b)=>a-b);
  if (!errors.every(e=>e<=255/s.scale+.003)) bad.push(name+' filmic '+errors.at(-1));
  console.log(name,'filmic',s.bytes,'B',s.regions,'regions, p95, peak per 255',errors[949],errors[999]);
}

for (const e of pick(['Chrome', 'WebKit', 'Firefox'])) {
  const { browser, page } = await open(e), name = e[0];
  await checkFilmCurves(page,name);
  await checkFilmic(page,name);
  await checkPrime(page,name);
  for (const [label, s, inputs, moved, span] of solvers) {
    await page.setContent(`<!doctype html><style>* { box-sizing: border-box; margin: 0; padding: 0; } body { font: italic bold 23px serif; } ${s.css}</style>${html(s, inputs)}`, { timeout: 120000 });
    await page.evaluate(() => document.fonts.ready);
    const a = judge(s, inputs, await read(page), `${name} ${label}`, span);
    const write = (cols) => page.evaluate((cols) => { [...document.querySelectorAll('.row')].forEach((x, i) => ['r', 'g', 'b'].forEach((k, j) => x.style.setProperty(`--gamut-srgb-${k}`, cols[i][j]))); }, cols);
    await write(moved);
    const b = judge(s, moved, await read(page), `${name} ${label} (changed)`, span);
    // twelve changes in one task, one output read between each (so each is a style and layout pass), then all of them
    const last = [...inputs.slice(101), ...inputs.slice(0, 101)];
    await page.evaluate(([cols, n]) => { const rows = [...document.querySelectorAll('.row')], out = document.querySelector('.gamut-font-solver-read');
      for (let k = 0; k < 12; k++) { const sh = k === 11 ? n : (k * 37 + 5) % cols.length; rows.forEach((x, i) => ['r', 'g', 'b'].forEach((c, j) => x.style.setProperty(`--gamut-srgb-${c}`, cols[(i + sh) % cols.length][j]))); getComputedStyle(out).getPropertyValue('--gamut-out'); } }, [inputs, 101]);
    const t = judge(s, last, await read(page), `${name} ${label} (twelve changes)`, span);
    // what sits inside the reader keeps the page's font size (23px here), and the family the generator was given
    const inner = await page.evaluate(() => { const st = getComputedStyle(document.querySelector('.in')); return [st.fontSize, st.fontFamily, st.fontVariationSettings, st.fontStyle, st.fontWeight]; });
    if (inner[0] !== '23px' || inner[2] !== 'normal' || inner[3] !== 'italic' || inner[4] !== '700' || inner[1] !== (label === 'a map on uneven knots' ? 'monospace' : 'system-ui, sans-serif')) bad.push(`${name} ${label}: content inside the reader has font-size ${inner[0]} (the page's is 23px), family ${inner[1]}, variation settings ${inner[2]}, style ${inner[3]} (the page's is italic), weight ${inner[4]} (the page's is 700)`);
    const anims = await page.evaluate(() => document.getAnimations().length);
    if (anims) bad.push(`${name} ${label}: ${anims} animations on the page`);
    let time = '';
    if (process.env.TIME !== '0') {
      await page.setContent(`<!doctype html><style>* { box-sizing: border-box; margin: 0; padding: 0; } body { font: italic bold 23px serif; } ${s.css}</style>${html(s, inputs.slice(0, 64))}`, { timeout: 120000 });
      await page.evaluate(() => document.fonts.ready);
      const us = await page.evaluate(() => { const rows = [...document.querySelectorAll('.row')], outs = [...document.querySelectorAll('.gamut-font-solver-read')], ts = []; let q = 3;
        const r = () => ((q = (q * 16807) % 2147483647) / 2147483647);
        for (let k = 0; k < 11; k++) { const v = rows.map(() => [r(), r(), r()].map((x) => x.toFixed(4)));
          const t0 = performance.now(); rows.forEach((x, i) => ['r', 'g', 'b'].forEach((c, j) => x.style.setProperty(`--gamut-srgb-${c}`, v[i][j]))); outs.forEach((x) => getComputedStyle(x).getPropertyValue('--gamut-out'));
          if (k >= 2) ts.push(((performance.now() - t0) * 1000) / rows.length); }
        ts.sort((x, y) => x - y); return ts[ts.length >> 1]; });
      time = `; ${us.toFixed(0)} µs a distinct input`;
    }
    console.log(`${name} ${label}: ${a.ok} of ${inputs.length} the font's arithmetic (worst ${a.worst.toExponential(1)}), after a change ${b.ok} of ${inputs.length} (worst ${b.worst.toExponential(1)}), after twelve ${t.ok} of ${inputs.length}, ${anims} animations${time}`);
  }
  for (const { preset, s, list, moved } of nd) {
    const rows = list.map((p) => s.markup('<i class="in">x</i>').replace('<div class="', `<div style="${s.inputs.map((v, a) => `${v}: ${p[a]}`).join('; ')}" class="`)).join('');
    await page.setContent(`<!doctype html><style>body { font: 23px serif; } ${s.css}</style>${rows}`, { timeout: 120000 });
    await page.evaluate(() => document.fonts.ready);
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    const outs = [...s.steps.keys()].map((k) => (k < 3 ? `--gamut--fs-${preset}-o${k}` : s.outputs[1]));
    const readAll = (sel) => page.evaluate(([sel, outs]) => [...document.querySelectorAll(sel)].map((el) => { const cs = getComputedStyle(el); return [...outs.map((o) => +cs.getPropertyValue(o)), cs.getPropertyValue('--gamut-out')]; }), [sel, outs]);
    const judgeNd = (pts, got, what) => { let ok = 0; pts.forEach((p, i) => { const g = got[i];
      if (g && (ndNear(s, p, g, 'f2dot14') || ndNear(s, p, g, 'fixed1616')) && /^color\(srgb /.test(g[4])) ok++;
      else if (bad.length < 40) bad.push(`${name} ${preset} ${what} ${p}: ${g?.slice(0, 4).map((v) => +v.toFixed(5)).join(' ')} (${g?.[4]}), the fonts' arithmetic ${s.eval(p).map((v) => +v.toFixed(5)).join(' ')}`); });
      return ok; };
    const a = judgeNd(list, await readAll(`.${s.class}-out`), 'at load');
    const live = await page.evaluate(([cls, inputs, moved, outs]) => { [...document.querySelectorAll(`.${cls}`)].forEach((x, i) => inputs.forEach((v, k) => x.style.setProperty(v, moved[i][k])));
      return [...document.querySelectorAll(`.${cls}-out`)].map((el) => { const cs = getComputedStyle(el); return [...outs.map((o) => +cs.getPropertyValue(o)), cs.getPropertyValue('--gamut-out')]; }); }, [s.class, s.inputs, moved, outs]);
    const b = judgeNd(moved, live, 'changed, read in the same task');
    const inner = await page.evaluate(() => getComputedStyle(document.querySelector('.in')).fontSize);
    const counts = await page.evaluate(() => [[...document.querySelectorAll('*')].filter((x) => getComputedStyle(x).containerType !== 'normal').length, document.getAnimations().length]);
    if (counts[0] || counts[1]) bad.push(`${name} ${preset}: ${counts[0]} containers, ${counts[1]} animations`);
    if (inner !== '23px') bad.push(`${name} ${preset}: content inside the reader is ${inner}, not the page's 23px`);
    console.log(`${name} ${preset}: ${a} of ${list.length} the fonts' arithmetic at load, ${b} of ${moved.length} after every input changed in one task, ${counts[0]} containers, ${counts[1]} animations`);
  }
  await paletteCheck(page, name);
  await browser.close();
}
if (bad.length) console.log(`  ${bad.length} failing:\n  ${bad.join('\n  ')}`);
process.exit(bad.length ? 1 : 0);
