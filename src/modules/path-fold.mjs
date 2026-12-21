// Specialize a closed color expression over one to three declared scalar intervals.
// Loaded only when paths are requested. No dependency on the test or lab code.
import { contrastLinear, zcamEnvelope, pathLab, labLinear } from './static-fold.mjs';
import { solveSoftProofJs, PRESS_PROFILES } from './soft-proof-eval.mjs';
import { brotliCompressSync } from 'node:zlib';
import { expandedCounts, tally } from './expanded-counts.mjs';

const axes = [0, 1, 2];
const quantize = v => Math.round(v * 10000) / 10000;
const tolerance = .065 / 255;
const maxSamples = 3072;
const bytes = text => brotliCompressSync(text).length;

// Conservative screen, not a timing prediction. Count just the operand term
// of the Chrome / WebKit / Firefox instruction fits. Require 4x the rounded
// path budgets for initial style or an update (measurements in LOG.md).
const budget = [[4295, 200000], [7629, 500000], [4045, 150000]];

class Decline extends Error {}
function skip(reason) { throw new Decline(reason); }

function validate(paths) {
  if (!paths || typeof paths !== 'object' || Array.isArray(paths)) throw new TypeError('paths requires a map of custom properties to numeric intervals');
  for (const [prop, range] of Object.entries(paths)) {
    if (!/^--[a-zA-Z_][\w-]*$/.test(prop) || !Array.isArray(range) || range.length !== 2 ||
        !Number.isFinite(range[0]) || !Number.isFinite(range[1]) || !(range[1] > range[0]) ||
        !Number.isFinite(range[1] - range[0])) throw new TypeError('Invalid path range for ' + prop);
  }
}

// The final value stays in its original space. Fit the transfer-encoded
// channels so the linear toe of sRGB gets the same error budget as white.
function channels(value, direct) {
  const m = /^color\((srgb(?:-linear)?|xyz-d65|display-p3) ([^()\/]+)\)$/.exec(value) || /^(oklab)\(([^()\/]+)\)$/.exec(value);
  if (!m || (!direct && !m[1].startsWith('srgb'))) skip('output');
  const rgb = m[2].trim().split(/\s+/).map(Number);
  if (rgb.length !== 3 || rgb.some(c => !Number.isFinite(c) || Math.abs(c) > 2)) skip('range');
  return { space: m[1], rgb: direct || m[1] === 'srgb' ? rgb :
    rgb.map(c => Math.abs(c) <= .0031308 ? 12.92 * c : Math.sign(c) * (1.055 * Math.abs(c) ** (1 / 2.4) - .055)) };
}

// Reduce nested calls inside out without parsing a stylesheet per sample.
// Only the outer value is approximated. An undeclared var(), ambient input,
// deferred screen target or unrecognized argument abandons the whole call.
function evaluator(expression, context, stops=false) {
  const { paths, css, functions, scan, callAt, fold, opts: { all } } = context;
  if (/["'\\]|\b(?:currentcolor|inherit|initial|unset|revert)\b|\/\*/i.test(expression)) skip('open');
  const tokens = scan(expression, () => true);
  const calls = tokens.filter(([, name]) => Object.hasOwn(functions, name));
  if (!calls.length || calls[0][0] !== 0 || callAt(expression, 0, calls[0][2])?.end !== expression.length) skip('expression');
  let prop, second, third;
  const refs = [];
  for (const [at, name, open] of tokens) {
    if (name === 'var') {
      const ref = callAt(expression, at, open);
      const key = ref?.args.trim();
      if (!key || !Object.hasOwn(paths, key)) skip('open');
      // CSS substitutes tokens. A textual splice must not manufacture a
      // dimension, percentage or number from adjoining tokens.
      if (!/[\s,(]/.test(expression[at - 1]) || !/[\s,)/]/.test(expression[ref.end])) skip('tokens');
      prop ??= key;
      if (key!==prop) {
        second ??= key;
        if (second!==key) { third ??= key; if (third!==key) skip('open'); }
      }
      refs.push([at, ref.end, key]);
    } else if (!Object.hasOwn(functions, name) && !/^(color|rgba?|hsla?|hwb|oklch|oklab|lch|lab)$/.test(name)) {
      skip('expression');
    }
  }
  if (!prop) skip('open');
  if(stops && (third || calls.length!==1 || calls[0][1]!=='--gamut-fit-gradient'))skip('stops');
  const contrast=context.contrastPaths===true && (calls.length===1 || calls.length===2 && calls[1][1]==='--gamut-zcam') && refs.length===1 &&
    /^--gamut-(?:apca-text|wcag-cvd)$/.test(calls[0][1]);
  for (const [, name] of calls) {
    const f = functions[name];
    // Never interpolate a decision or a contrast guarantee, even inside a chain.
    if (!contrast && /(?:contrast-color|readable-text|apca-text|wcag-cvd|brand-repair|paint-unmix)$/.test(name)) skip('discrete');
    if (!stops && /^--gamut-(?:color-equal|delta-e|contrast-score|fit-gradient)$/.test(name)) skip('output');
    if (f.ambient?.some(p => css.includes(p + ':') || new RegExp(p + '\\s*:').test(css))) skip('ambient');
  }
  const name=calls[0][1];
  const pipeline=[
    'fit-screen,zcam','fit-screen,soft-proof','cam16-fit,zcam,spectral-31',
  ].includes(calls.map(c=>c[1].slice(8)).join(','));
  const smooth=stops || pipeline || calls.length===1 && /^--gamut-(?:palette-step|hct|cam16-fit|ciede2000-fit|minde-3d|cam16-vc|hct-vc|okhsv|hdr-tone|color-mix)$/.test(name);
  // Material rounds to bytes. Fit the underlying channels and round once
  // in CSS. Keep tone 99's yellow exception on the original solver.
  const bytesOut=smooth && /^--gamut-(?:palette-step|hct)$/.test(name);
  if (bytesOut && refs.some(([, ,key])=>paths[key][0]<=99.0001 && paths[key][1]>=98.9999)) skip('discrete');
  if (third) {
    if (calls.length!==1 || refs.length!==3) skip('open');
    const slots={'--gamut-zcam':[1,2,3],'--gamut-okhsl':[0,1,2],'--gamut-soft-proof':[1,2,4]}[name];
    const args=callAt(expression,0,calls[0][2]).args.split(',');
    if (!slots || slots.some(i=>!/^\s*var\(\s*--[\w-]+\s*\)\s*$/.test(args[i]))) skip('open');
  } else if (second) {
    const args=callAt(expression,0,calls[0][2]).args;
    const paired=/^--gamut-(?:zcam|okhsl|soft-proof|cmyk-from)$/.test(name) &&
      /^[^,]+,\s*var\(\s*--[\w-]+\s*\)\s*,\s*var\(\s*--[\w-]+\s*\)\s*(?:,|$)/.test(args);
    if ((!pipeline && calls.length!==1) || refs.length!==2 || (!smooth && !paired)) skip('open');
  }
  const direct=contrast || smooth || !!second || calls.length===1 && /^--gamut-(?:soft-proof|zcam|fit-screen)$/.test(name);
  const [lo, hi] = paths[prop];
  const secondRange = paths[second];
  function at(t,u,z,polar=false) {
    let s = expression;
    const v = String(t === 1 ? hi : lo + t * (hi - lo));
    const w = second && String(u===1 ? secondRange[1] : secondRange[0]+u*(secondRange[1]-secondRange[0]));
    for (let i=refs.length-1;i>=0;--i) {
      const [start,end,key]=refs[i];
      const scalar=key===prop ? v:key===second ? w:String(paths[third][0]+z*(paths[third][1]-paths[third][0]));
      s=s.slice(0,start)+scalar+s.slice(end);
    }
    const spans = scan(s, name => Object.hasOwn(functions, name));
    for (let i = spans.length - 1; i >= 0; --i) {
      const [offset, name, open] = spans[i];
      const call = callAt(s, offset, open);
      const got = call && functions[name].read(call.args, { all: all && i === 0 });
      if (!got || got.refuse) skip('open');
      const value = fold(name, got, { continuous: bytesOut });
      if (value == null) skip('open');
      s = s.slice(0, offset) + value + s.slice(call.end);
    }
    if(stops)return s.split(',').map(c=>channels(c.trim(),true));
    if (polar || third && name!=='--gamut-soft-proof') {
      const rgb=pathLab(s);
      if(!rgb) skip('output');
      return {space:'oklab',rgb,restore:polar?channels(s,direct).space:undefined};
    }
    const out=channels(s,direct);
    // Interpolate after converting the final fit to linear light.
    // Gamut clipping and intermediate rounding stay inside the oracle.
    if (pipeline && second && ['display-p3','srgb'].includes(out.space))
      return {space:'srgb-linear',rgb:contrastLinear(s),restore:out.space};
    return out;
  }
  return { prop, lo, hi, second, secondRange, third, thirdRange:paths[third], at, contrast, direct, smooth, bytesOut, appearance:pipeline && calls[1][1]==='--gamut-zcam', names: calls.map(([, name]) => name) };
}

// Refine a common grid, then merge separately per lane. Check each proposed
// merge against every acquired point inside it, not just the two endpoints.
function fit(path) {
  const samples = new Map();
  let space;
  function sample(t) {
    if (!samples.has(t)) {
      if (samples.size >= maxSamples) skip('sample-budget');
      const point = path.at(t);
      space ??= point.space;
      if (point.space !== space) skip('space');
      samples.set(t, point.rgb);
    }
    return samples.get(t);
  }
  const grid = [0];
  function refine(a, b, depth) {
    const start = sample(a).map(quantize), end = sample(b).map(quantize);
    let split = false;
    for (const u of [.25, .5, .75]) {
      const v = sample(a + u * (b - a));
      if (axes.some(i => Math.abs(v[i] - start[i] - u * (end[i] - start[i])) > tolerance)) split = true;
    }
    if (!split) { grid.push(b); return; }
    if (depth === 16) skip('sharp');
    const mid = (a + b) / 2;
    refine(a, mid, depth + 1);
    refine(mid, b, depth + 1);
  }
  for (let k = 0; k < 32; k++) refine(k / 32, (k + 1) / 32, 0);
  const data = [...samples].sort(([a], [b]) => a - b);
  const curves = axes.map(i => {
    const points = [[0, quantize(sample(0)[i])]];
    for (let j = 0; j < grid.length - 1;) {
      const [a, y] = points.at(-1);
      let k = j + 1;
      while (k + 1 < grid.length) {
        const b = grid[k + 1], slope = (quantize(sample(b)[i]) - y) / (b - a);
        if (data.some(([x, v]) => x > a && x < b && Math.abs(y + slope * (x - a) - v[i]) > tolerance)) break;
        k++;
      }
      const b = grid[k], z = quantize(sample(b)[i]);
      const scale = Math.max(1, Math.abs(path.lo) / (path.hi - path.lo), Math.abs(path.hi) / (path.hi - path.lo));
      if (Math.abs((z - y) / (b - a)) * scale * 2 ** -22 * 255 > .025) skip('sharp');
      points.push([b, z]);
      j = k;
    }
    return points;
  });
  if (curves.reduce((s, c) => s + c.length, 0) > 256) skip('knots');
  const knots = [...new Set(curves.flatMap(c => c.map(([x]) => x)))].sort((a, b) => a - b);
  const tests = [...knots, ...knots.slice(1).map((x, i) => (x + knots[i]) / 2),
    ...Array.from({ length: 257 }, (_, i) => (i + .5) / 257)];
  let worst = 0;
  for (const t of tests) {
    const want = sample(t);
    for (const i of axes) {
      const c = curves[i];
      let k = 1;
      while (k < c.length - 1 && c[k][0] < t) k++;
      const [a, y] = c[k - 1], [b, z] = c[k];
      const got = y + (t - a) * (z - y) / (b - a);
      worst = Math.max(worst, 255 * Math.abs(want[i] - got));
    }
  }
  if (!(worst <= .10)) skip('accuracy');
  return { ...path, curves, space, worst, samples: samples.size };
}

// A separate delay keeps changes of the control from reparsing the table.
// Positions are explicit at every change of interval width.
function timing(c) {
  return 'linear(' + c.map(([x, y], i) => {
    const implicit = !i || i === c.length - 1 || x - c[i - 1][0] === c[i + 1][0] - x;
    return Math.round(y * 10000) + (implicit ? '' : ' ' + +(x * 100).toFixed(7) + '%');
  }).join(',') + ')';
}

function emit(path, id) {
  const animations = [];
  let prelude = '';
  const colors = path.curves.map((c, i) => {
    if (c.every(([, v]) => v === c[0][1])) return c[0][1];
    const key = 'gp' + id + i, prop = '--' + key;
    prelude += '@property ' + prop + '{syntax:"<number>";inherits:false;initial-value:0}' +
      '@keyframes ' + key + '{from{' + prop + ':0}to{' + prop + ':.0001}}';
    animations.push(key + ' 1000000s ' + timing(c) + ' paused both');
    return 'var(' + prop + ')';
  });
  const { lo, hi, prop } = path;
  const x = lo === 0 && hi === 1 ? 'var(' + prop + ')' : '(var(' + prop + ') - ' + lo + ')/' + (hi - lo);
  const delay = 'calc(-1000000s * clamp(0,' + x + ',1))';
  const color = 'color(srgb ' + colors.join(' ') + ')';
  const value = path.space === 'srgb' ? color : 'color(from ' + color + ' srgb-linear r g b)';
  return { animations, delay, value, prelude };
}

// These single calls return all three opaque channels in one rectangular
// space. Carry t once in a relative origin. A low-degree polynomial often
// covers the whole interval. Keep clamped segments at changes of slope
// (in particular at the ink limit). Never approximate a decision.
function relative(space, args, forms, bytesOut) {
  if (bytesOut) forms=forms.map(x=>'round(nearest,'+x+',.00392156862745)');
  const head=space==='oklab' ? 'oklab(from oklab(.5 '+args.join(' ')+')' :
    'color(from color('+space+' '+args.join(' ')+' 0) '+space;
  return head+' '+forms.join(' ')+')';
}

// Adjacent ramps share their change of slope. Join pieces if the
// combined chord still fits every sampled input. A lane that bends
// less than its neighbors often needs fewer knots than the tree.
function joinChords(pieces,samples,err,channels) {
  const result=[];
  // Search the already sampled 1/512 grid. A long chord has to
  // agree at the offset samples as well as the regular grid.
  let a=0;
  while(a<1) {
    const x=samples.get(a);
    let lo=512*a,hi=513;
    while(hi-lo>1) {
      const mid=(hi+lo)>>1,b=mid/512,y=samples.get(b);
      let ok=true;
      for(const [t,rgb] of samples) if(t>a && t<b &&
          channels.some(k=>err(rgb[k],x[k]+(y[k]-x[k])*(t-a)/(b-a))>.024)){
        ok=false;
        break;
      }
      if(ok)lo=mid;
      else hi=mid;
    }
    const b=lo/512;
    if(b===a || result.length+1>=pieces.length)return pieces;
    result.push({a,b,x,y:samples.get(b)});
    a=b;
  }
  return result;
}

function additive(lane,k,pieces,samples,err,arg) {
  if(!lane.ramps)return lane;
  const knots=joinChords(pieces,samples,err,[k]);
  const terms=[];
  let slope=0;
  for(const {a,b,x,y} of knots) {
    const next=(y[k]-x[k])/(b-a);
    const delta=+(next-slope).toFixed(9);
    if(delta)terms.push([a,delta]);
    slope=next;
  }
  const first=knots[0].x[k];
  const text='calc('+first+terms.map(([t,v])=>' + '+v+'*'+(t?'max(0,'+arg+' - '+t+')':arg)).join('')+')';
  const at=t=>terms.reduce((v,[a,d])=>v+d*Math.max(0,t-a),first);
  return {text,at,knots:knots.length+1};
}

// Compare in authored units. Compute the percentage scale once at build time.
function dispatch(path,lanes,sample,space,err,samples) {
  if (path.bytesOut || !['srgb-linear','srgb','display-p3'].includes(space) ||
      Math.max(...lanes.map(l=>l.knots))<9) return;
  const {prop,lo,hi}=path;
  let pieces=[];
  function split(a,b) {
    if (pieces.length>48) return false;
    const x=sample(a),y=sample(b);
    const off=t=>axes.some(k=>err(sample(a+(b-a)*t)[k],x[k]+t*(y[k]-x[k]))>.027);
    if ([.25,.5,.75].some(off)) return b-a>1/2048 && split(a,(a+b)/2) && split((a+b)/2,b);
    pieces.push({a,b,x,y});
    return true;
  }
  for(let i=0;i<4;i++)if(!split(i/4,(i+1)/4))return;
  if(pieces.length<8)return;
  const joined=joinChords(pieces,samples,err,axes);
  if(joined.length>=8)pieces=joined;
  const pos=t=>lo+(hi-lo)*t;
  const paint=v=>'color('+space+' '+v.join(' ')+')';
  function tree(a,b) {
    const m=(a+b)>>1;
    if (m!==a) return 'if(style('+prop+' < '+pos(pieces[m].a)+'):'+tree(a,m)+';else:'+tree(m,b)+')';
    const {x,y,a:l,b:r}=pieces[a];
    return 'color-mix(in '+space+','+paint(x)+','+paint(y)+' clamp(0%,(var('+prop+') - '+pos(l)+')*'+(100/((r-l)*(hi-lo)))+'%,100%))';
  }
  return {pieces,value:tree(0,pieces.length)};
}

function directPath(path,branchPaths) {
  const { lo, hi, prop } = path;
  const samples = new Map();
  let space;
  function sample(t) {
    if (!samples.has(t)) {
      if (samples.size >= maxSamples) skip('sample-budget');
      const point = path.at(t);
      space ??= point.space;
      if (point.space !== space) skip('space');
      samples.set(t, point.rgb);
    }
    return samples.get(t);
  }
  const scale = Math.max(1, Math.abs(lo)/(hi-lo), Math.abs(hi)/(hi-lo));
  if (scale > 64 || !Number.isFinite(Math.fround(hi-lo)) || !Math.fround(hi-lo)) skip('range');
  const grid = Array.from({ length: 513 }, (_, i) => i/512);
  for (const t of grid) sample(t);
  const arg = space==='oklab' ? 'a' : space === 'xyz-d65' ? 'x' : 'r';
  const gamma = x => Math.abs(x) <= .0031308 ? 12.92*x :
    Math.sign(x)*(1.055*Math.abs(x)**(1/2.4) - .055);
  // Limit native channels to .05 and transfer-encoded sRGB to .10 per 255.
  // Leave less than .00034 of one byte before quantizing. Also test the
  // actual side of every sampled half-byte boundary after float rounding.
  const err = (x,y) => (path.bytesOut ? 150:1)*255*Math.max(Math.abs(x-y),
    space === 'srgb-linear' ? .5*Math.abs(gamma(x)-gamma(y)) : 0);
  const round = n => +n.toFixed(9);
  function lane(k) {
    // Newton divided differences on an equally spaced grid.
    for (let d=1; d<=4; d++) {
      const c = Array.from({length:d+1}, (_,i)=>sample(i/d)[k]);
      for (let j=1; j<=d; j++) for (let i=d; i>=j; i--) c[i]=(c[i]-c[i-1])*d/j;
      if (c.some(x=>Math.abs(x)>4)) continue;
      const at = t => {
        let v = round(c[d]);
        for (let i=d-1; i>=0; i--) v=round(c[i])+(t-round(i/d))*v;
        return v;
      };
      if (!grid.every(t=>err(at(t),sample(t)[k])<(branchPaths?.027:.032))) continue;
      let text = String(round(c[d]));
      for (let i=d-1; i>=0; i--) {
        const x = i ? '('+arg+' - '+round(i/d)+')' : arg;
        text = '('+round(c[i])+' + '+x+'*'+text+')';
      }
      return {at,text:'calc'+text,knots:d+1};
    }
    const terms = [];
    const split = (a,b) => {
      const x=sample(a)[k], y=sample(b)[k];
      if ([.25,.5,.75].some(u=>err(sample(a+u*(b-a))[k], x+u*(y-x))>(branchPaths?.027:.032))) {
        if (b-a<1/2048) skip('sharp');
        split(a,(a+b)/2);
        split((a+b)/2,b);
      } else if (x!==y) {
        if (terms.length>=32) skip('knots');
        terms.push([a,b-a,round(y-x)]);
      }
    };
    // Start from four intervals. The separate dense validation rejects
    // narrower missed features instead of interpolating through them.
    for (let j=0; j<4; j++) split(j/4,(j+1)/4);
    const first=sample(0)[k];
    const text='calc('+first+terms.map(([a,w,v])=>' + '+v+'*clamp(0,('+arg+' - '+a+')/'+w+',1)').join('')+')';
    const at=t=>terms.reduce((x,[a,w,v])=>x+v*Math.max(0,Math.min(1,(t-a)/w)),first);
    return {at,text,ramps:true,knots:terms.length+1};
  }
  let lanes=axes.map(lane);
  for (let i=0; i<257; i++) sample((i+.5)/257);
  const tree=branchPaths===true && dispatch(path,lanes,sample,space,err,samples);
  if(tree)lanes=lanes.map((l,k)=>additive(l,k,tree.pieces,samples,err,arg));
  let worst=0;
  for (const [t,rgb] of samples) {
    // Include the normalized control's float rounding on narrow intervals.
    for (const u of [t, Math.fround((Math.fround(lo+(hi-lo)*t)-Math.fround(lo))/Math.fround(hi-lo))]) {
      for (const k of axes) {
        const v=lanes[k].at(Math.max(0,Math.min(1,u)));
        if (path.bytesOut && Math.round(255*v)!==Math.round(255*rgb[k])) skip('rounding');
        worst=Math.max(worst,err(v,rgb[k]));
      }
    }
  }
  if (!(worst<=.05)) skip('accuracy');
  let fastValue,segments;
  if(tree){
    let peak=0;
    for(const [t,rgb] of samples) {
      const {a,b,x,y}=tree.pieces.find(p=>t<=p.b);
      const loEdge=lo+a*(hi-lo),width=(b-a)*(hi-lo);
      const u=(Math.fround(lo+t*(hi-lo))-Math.fround(loEdge))/Math.fround(width);
      for(const k of axes)peak=Math.max(peak,err(x[k]+(y[k]-x[k])*u,rgb[k]));
    }
    if(peak<=.03 && worst<=.03) {
      fastValue=tree.value;
      segments=tree.pieces.length;
      worst=Math.max(worst,peak);
    } else return directPath(path,false);
  }
  if (path.bytesOut) worst=0;
  const x='clamp(0,(var('+prop+') - '+lo+')/'+(hi-lo)+',1)';
  const value=relative(space,[x,0],lanes.map(l=>l.text),path.bytesOut);
  return { ...path, space, samples:samples.size, worst, knots:lanes.map(l=>l.knots),
    value, fastValue, segments, animations:[], prelude:'' };
}


// Interpolate a rectangular grid with nested Newton polynomials.
// r,g (or x,y for XYZ) carry the two normalized coordinates exactly once.
// The first trial is bilinear. Check the rounded literals and every
// deleted product against a separate lattice before emitting the result.
function surface(path, limit = .115) {
  const ranges = [[path.lo,path.hi],path.secondRange];
  let centered = false;
  const normalized = ranges.map(([lo,hi])=>{
    const span = hi-lo;
    if (!(Math.max(Math.abs(lo),Math.abs(hi))/span <= 64) ||
        !Number.isFinite(Math.fround(span)) || !Math.fround(span)) skip('range');
    return t => {
      const origin = centered ? (hi+lo)/2 : lo;
      return Math.max(centered ? -1 : 0, Math.min(1,
        Math.fround((Math.fround(lo+t*span)-Math.fround(origin))/Math.fround(centered ? span/2 : span))));
    };
  });
  const samples = new Map();
  let space,restore;
  function point(x,y) {
    const id = x+' '+y;
    if (!samples.has(id)) {
      if (samples.size >= maxSamples) skip('sample-budget');
      const p = path.at(x,y);
      if(!samples.size) restore=p.restore;
      if(restore!==p.restore) skip('space');
      space ??= p.space;
      if (space!==p.space || p.rgb.some(v=>!Number.isFinite(v))) skip('space');
      samples.set(id,{ x, y, rgb:p.rgb });
    }
    return samples.get(id).rgb;
  }
  const grid = (n, offset=0) => Array.from({length:n+(offset ? 0:1)},(_,i)=>(i+offset)/n);
  for (const x of grid(32)) for (const y of grid(32)) point(x,y);
  for (const x of grid(25,.29)) for (const y of grid(25,.61)) point(x,y);
  const [u,v] = space==='oklab' ? ['a','b'] : space==='xyz-d65' ? ['x','y'] : ['r','g'];
  const round = x=>+x.toFixed(8);
  const offset = (i,n)=>centered ? 0 : round(i/n);
  function coefficients(row) {
    if (centered) {
      const [a,b,c]=row;
      return [b,(c-a)/2,(c+a)/2-b];
    }
    const c = row.slice(), n = c.length-1;
    for (let d=1;d<=n;d++) for (let i=n;i>=d;i--) c[i]=(c[i]-c[i-1])*n/d;
    return c;
  }
  function evaluate(row,x) {
    let y = row.at(-1);
    for (let i=row.length-2;i>=0;i--) y=row[i]+(x-offset(i,row.length-1))*y;
    return y;
  }
  function expression(row,arg) {
    let s = row.at(-1);
    for (let i=row.length-2;i>=0;i--) {
      const x = i && !centered ? '('+arg+' - '+offset(i,row.length-1)+')' : arg;
      s = s==='0' ? row[i] : '('+row[i]+' + '+x+'*'+s+')';
    }
    return s;
  }
  function basis(n,t) {
    const row=[1];
    for (let i=0;i<n;i++) row.push(row[i]*(t-offset(i,n)));
    return row;
  }
  for (const [dx,dy,shift] of [[1,1],[1,2],[2,1],[2,2,true],[2,2],[2,3],[3,2],[3,3],[4,4]]) {
    centered=!!shift;
    const local=t=>centered ? 2*t-1 : t;
    const nodes = grid(dy).map(y=>grid(dx).map(x=>point(x,y)));
    const tests = [...samples.values()].map(({x,y,rgb})=>({x:local(x),y:local(y),tx:x,ty:y,rgb,a:basis(dx,local(x)),b:basis(dy,local(y))}));
    const forms = [];
    let worst = 0;
    for (const k of axes) {
      const rows = nodes.map(row=>coefficients(row.map(rgb=>rgb[k])));
      const cols = grid(dx).map((_,i)=>coefficients(rows.map(row=>row[i])).map(round));
      const terms = cols.flatMap((col,i)=>col.map((z,j)=>({i,j,z}))).filter(t=>t.z);
      if (terms.some(t=>Math.abs(t.z)>8)) break;
      const at = (x,y)=>evaluate(cols.map(c=>evaluate(c,y)),x);
      const errors = tests.map(({x,y,rgb})=>at(x,y)-rgb[k]);
      if (errors.some(d=>255*Math.abs(d)>limit)) break;
      for (const {i,j,z} of terms.sort((a,b)=>Math.abs(a.z)-Math.abs(b.z))) {
        if (!i && !j) continue;
        const delta = ({a,b})=>a[i]*b[j]*z;
        const e=tests.map((p,m)=>errors[m]-delta(p));
        // A constant shift balances the two extreme residuals.
        const c=cols[0][0];
        const a=centered ? round(c-(Math.min(...e)+Math.max(...e))/2) : c;
        const tol=centered && !path.bytesOut ? Math.min(limit+.003,.118) : limit;
        if (e.some(d=>255*Math.abs(d+a-c)>tol)) continue;
        cols[i][j]=0;
        cols[0][0]=a;
        e.forEach((d,m)=>errors[m]=d+a-c);
      }
      for (const {x,y,tx,ty,rgb} of tests) {
        const a=normalized[0](tx), b=normalized[1](ty);
        for (const value of [at(x,y),at(a,b),at(a,y),at(x,b)]) {
          if (path.bytesOut && Math.round(255*value)!==Math.round(255*rgb[k])) worst=Infinity;
          worst=Math.max(worst,255*Math.abs(value-rgb[k]));
        }
      }
      const text = expression(cols.map(col=>expression(col.map(String),v)),u);
      forms.push(text.startsWith('(') ? 'calc'+text : text);
    }
    if (forms.length!==3 || !(worst<=limit+(path.bytesOut ? 0 : centered ? .004 : .002))) continue;
    const args = ranges.map(([lo,hi],i)=>{
      const origin=centered ? (lo+hi)/2 : lo;
      const span=centered ? (hi-lo)/2 : hi-lo;
      return 'clamp('+(centered ? -1:0)+',(var('+(i ? path.second:path.prop)+') - '+origin+')/'+span+',1)';
    });
    if (path.bytesOut) worst=0;
    const result = relative(space,args,forms,path.bytesOut);
    const value = restore ? 'color(from '+result+' '+restore+' r g b)' : result;
    return { ...path, space, worst, samples:samples.size, knots:[dx+1,dy+1], value, animations:[], prelude:'' };
  }
  skip('accuracy');
}

// A relative origin supplies all three scalars once. Fit constant,
// first and second differences, then remove terms only when the
// full grid and an offset grid still meet the error bound.
function sparseBox(path) {
  const two=!path.third;
  const dims=two?[0,1]:axes;
  const ranges=[[path.lo,path.hi],path.secondRange];
  if(!two)ranges.push(path.thirdRange);
  const limit=two?.088:.135;
  const read=(x,y,z)=>path.at(x,y,z,two);
  if (ranges.some(([a,b])=>Math.max(Math.abs(a),Math.abs(b))/(b-a)>64 || !Number.isFinite(Math.fround(b-a)) || !Math.fround(b-a))) skip('range');
  const {space:originSpace,restore}=read(.5,.5,.5);
  const lab=originSpace==='oklab';
  const points=[];
  for(const [n,offset] of two?[[32,0],[25,.37]]:[[10,0],[9,.37]]){
    const count=n+(offset?0:1);
    for(let i=0;i<count**dims.length;i++){
      const t=dims.map(k=>(Math.floor(i/(count**k))%count+offset)/n);
      const {space,rgb,restore:target}=read(...t);
      if(target!==restore)skip('space');
      if(space!==(lab?'oklab':'srgb-linear') || rgb.some(x=>!Number.isFinite(x))) skip('space');
      points.push({v:t.map((x,k)=>lab && k===2?x:2*x-1),rgb});
    }
  }
  const center=dims.map(()=>0);
  const sample=v=>read(...v.map(x=>(1+x)/2)).rgb;
  const base=sample(center);
  const terms=[[[],base.slice()]];
  for(const i of dims){
    const at=x=>sample(center.with(i,x));
    const a=at(-1),b=at(1);
    terms.push([[i],axes.map(k=>(b[k]-a[k])/2)]);
    terms.push([[i,i],axes.map(k=>(b[k]+a[k])/2-base[k])]);
    for(let j=0;j<i;j++){
      const cross=(x,y)=>sample(center.with(i,x).with(j,y));
      const [pp,pm,mp,mm]=[cross(1,1),cross(1,-1),cross(-1,1),cross(-1,-1)];
      terms.push([[i,j],axes.map(k=>(pp[k]-pm[k]-mp[k]+mm[k])/4)]);
    }
  }
  if(lab && !two){
    // Lightness carries the third control in [0,1]. Translate z=2L-1.
    const row=p=>terms.find(([q])=>q.join()===p.join())[1];
    const z=row([2]),zz=row([2,2]);
    for(const k of axes){
      row([])[k]+=zz[k]-z[k];
      z[k]=2*z[k]-4*zz[k];
      zz[k]*=4;
      for(const i of [0,1]){
        row([i])[k]-=row([2,i])[k];
        row([2,i])[k]*=2;
      }
    }
  }
  for(const [,c] of terms)for(const k of axes)c[k]=+c[k].toFixed(8);
  const model=x=>lab?labLinear(x):x;
  const samples=points.map(({v,rgb})=>({v,ref:model(rgb)}));
  function error(){
    let worst=0;
    for(const {v,ref} of samples){
      const out=model(axes.map(k=>terms.reduce((s,[p,c])=>s+p.reduce((w,j)=>w*v[j],c[k]),0)));
      for(const k of axes) worst=Math.max(worst,255*Math.abs(out[k]-ref[k]));
      if(!(worst<=limit)) break;
    }
    return worst;
  }
  let worst=error();
  if(!(worst<=limit))skip('accuracy');
  const candidates=terms.slice(1).flatMap(([,c])=>axes.map(k=>[c,k,c[k]])).sort((a,b)=>Math.abs(a[2])-Math.abs(b[2]));
  for(const [c,k,x] of candidates){
    if(!x || Math.abs(x)>.003)continue;
    c[k]=0;
    const delta=error();
    if(delta<=limit)worst=delta;
    else c[k]=x;
  }
  // Keep a centered slider in its original units when its scale is
  // modest. Fold the scale into the coefficients and factor repeated
  // products such as b*(p + q*a + r*b). Inputs are in the declared box.
  const scales=ranges.map(([a,b],k)=>(!lab||k!==2) && -a===b && b>=.01 && b<=64 ? b:1);
  const names=lab?'abl':'rgb';
  const forms=axes.map(k=>{
    const parts=[String(terms[0][1][k])];
    for(const i of dims) {
      const inner=[];
      for(const [p,c] of terms) {
        if(p[0]!==i || !c[k])continue;
        const w=+p.reduce((v,j)=>v/scales[j],c[k]).toPrecision(9);
        inner.push(p.length===2?w+'*'+names[p[1]]:String(w));
      }
      if(inner.length)parts.push(names[i]+'*'+(inner.length===1?inner[0]:'('+inner.join(' + ')+')'));
    }
    return 'calc('+parts.join(' + ')+')';
  });
  const args=ranges.map(([a,b],k)=>{
    const v='var('+[path.prop,path.second,path.third][k]+')';
    const light=lab && k===2;
    if(!light && -a===b && b===scales[k])return v;
    return 'calc(('+v+' - '+(light?a:(a+b)/2)+')/'+((b-a)/(light?1:2))+')';
  });
  const origin=lab?'oklab(from oklab('+(args[2]??'.5')+' '+args[0]+' '+args[1]+')':'color(from color(srgb-linear '+args.join(' ')+') srgb-linear';
  const fitted=origin+' '+forms.join(' ')+')';
  const value=restore && restore!=='oklab' ? 'color(from '+fitted+' '+restore+' r g b)' : fitted;
  return {...path,value,worst,knots:dims.map(()=>3),samples:points.length,animations:[],prelude:''};
}

function fitDirect(plan,expr,context) {
  if(plan.third)return sparseBox(plan);
  if(plan.contrast)return contrastPath(plan,expr,contrastLinear);
  if(!plan.second)return directPath(plan,context.branchPaths);
  if(plan.appearance) {
    try { return sparseBox(plan); }
    catch(e) { if(!(e instanceof Decline)) throw e; }
  }
  return surface(plan,plan.bytesOut ? .00035 : plan.smooth ? .068 : undefined);
}

// A contrast floor is a different objective from color accuracy. Only
// opt in for a fixed seed, zero severity and a single lightness control.
// Bound every interval, including the one touching the switch. In linear
// RGB each channel of fixed-C,h OKLCH is cubic in L. Its four Bernstein
// coefficients enclose it even at a stationary point or a clipping edge.
function contrastPath(path, expression, linear) {
  const {lo,hi,prop}=path;
  const z=/^--gamut-(wcag-cvd|apca-text)\(\s*--gamut-zcam\(\s*(#[a-fA-F\d]{3}(?:[a-fA-F\d]{3})?)\s*,\s*var\(\s*--[\w-]+\s*\)\s*\)\s*,\s*(#[a-fA-F\d]{3}(?:[a-fA-F\d]{3})?)\s*,\s*([.\d]+)\s*,\s*0\s*\)$/.exec(expression);
  const m=/^--gamut-(wcag-cvd|apca-text)\(\s*oklch\(\s*var\(\s*--[\w-]+\s*\)\s+([.\d]+)\s+([-+.\d]+)\s*\)\s*,\s*(#[\da-fA-F]{3}(?:[\da-fA-F]{3})?)\s*,\s*([.\d]+)\s*,\s*0\s*\)$/.exec(expression);
  if (!z && (!m || lo<0 || hi>1 || +m[2]>.4 || !Number.isFinite(+m[2]) || !(Math.abs(+m[3])<=360))) skip('discrete');
  if(z && (lo < -80 || hi>80)) skip('range');
  const ap=(z??m)[1]==='apca-text', goal=+(z?z[4]:m[5]), floor=goal+(ap?.25:.015);
  if (!(goal>=(ap?15:1))) skip('discrete');
  const unit=x=>Math.max(0,Math.min(1,x));
  const ink=z?z[3]:m[4];
  const seed=linear(ink).map(unit);
  const envelope=z && zcamEnvelope(z[2]);
  const background=envelope?envelope.at:t=>linear('oklch('+t+' '+m[2]+' '+m[3]+')');
  const gray=v=>{
    if (!ap) return .2126*v[0]+.7152*v[1]+.0722*v[2];
    const [r,g,b]=v.map(x=>(x<=.0031308?12.92*x:1.055*x**(1/2.4)-.055)**2.4);
    const y=.2126729*r+.7151522*g+.072175*b;
    return y+Math.max(0,.022-y)**1.414;
  };
  const score=(p,f,b)=>ap?114*(p?f**.62-b**.65:b**.56-f**.57)-2.7:
    p?(f+.05)/(b+.05):(b+.05)/(f+.05);
  const light=gray([1,1,1]),dark=gray([0,0,0]);
  const prefersLight=t=>{
    const y=gray(background(t).map(unit));
    return score(1,light,y)>score(0,dark,y);
  };
  if (!prefersLight(lo) || prefersLight(hi)) skip('polarity');
  let left=lo,right=hi;
  for(let j=0;j<42;j++){
    const mid=(left+right)/2;
    if (prefersLight(mid)) left=mid;
    else right=mid;
  }
  const flip=(left+right)/2;
  const steps=256;
  function slope(p) {
    const span=(p?lo:hi)-flip;
    if (Math.abs(span)<.01) skip('range');
    let s=2;
    for (let j=0;j<steps;j++) {
      const [a,b,c,d]=[0,1,2,3].map(i=>background(flip+span*(j+i/3)/steps));
      const limit=gray(envelope?envelope.bound(a,d,p).map(unit):axes.map(k=>{
        const u=27*b[k]-8*a[k]-d[k],v=27*c[k]-a[k]-8*d[k];
        return unit((p?Math.max:Math.min)(a[k],(2*u-v)/18,(2*v-u)/18,d[k]));
      }));
      const safe=t=>score(p,gray(seed.map(x=>p+(x-p)*unit(t*(j+1)/steps))),limit)>=floor;
      if (!safe(0)) skip('unreachable');
      if (safe(s)) continue;
      let l=0,h=s;
      for(let i=0;i<20;i++){
        const mid=(l+h)/2;
        if (safe(mid)) l=mid;
        else h=mid;
      }
      s=l;
    }
    if (s<.01) skip('contrast');
    return +(.99*s/span).toPrecision(8);
  }
  const a=slope(0),b=slope(1);
  const x='(var('+prop+') - '+flip+')';
  const p='max(0,sign('+flip+' - var('+prop+')))';
  const value='color-mix(in srgb-linear,'+ink+' calc(100%*clamp(0,max('+x+'*'+a+','+x+'*'+b+'),1)),color(srgb-linear '+[p,p,p].join(' ')+'))';
  return {...path,flip,goal,value,samples:2*steps*4+44,knots:[2,2],animations:[],prelude:''};
}

// Fit every stop over the same box. Refuse the entire declaration if
// any one channel bends too far, including after float input rounding.
function fitStops(path) {
  const {lo,hi,prop,second,secondRange:[u,v]=[0,1]}=path;
  if([[lo,hi],[u,v]].some(([a,b])=>!Number.isFinite(Math.fround(b-a)) || Math.fround(a)===Math.fround(b)))skip('range');
  const grid=[];
  function sample(x,y) {
    const values=path.at(x,y);
    if(values.length!==5 || values.some(c=>c.space!=='srgb'))skip('stops');
    grid.push([x,y,values.flatMap(c=>c.rgb)]);
    return grid.at(-1)[2];
  }
  const start=sample(0,0),right=sample(1,0);
  if(second) {
    for(let i=0;i<=16;i++)for(let j=0;j<=16;j++)if(j || (i>0 && i<16))sample(i/16,j/16);
    for(let i=0;i<16;i++)for(let j=0;j<16;j++)sample((i+.5)/16,(j+.5)/16);
  } else for(let i=1;i<512;i++)sample(i/512,0);
  const round=v=>+v.toFixed(9);
  const mid=(lo+hi)/2,other=(u+v)/2;
  const x='(var('+prop+') - '+mid+')',y='(var('+second+') - '+other+')';
  // Centering the grid makes the two linear terms orthogonal. Fit
  // their slopes over every row to damp the mapper's stopping error.
  const samples=grid.map(([s,t,row])=>({
    x:s-.5,y:t-.5,row,
    dx:Math.fround(lo+(hi-lo)*s)-Math.fround(mid),
    dy:Math.fround(u+(v-u)*t)-Math.fround(other),
  }));
  const sum=f=>samples.reduce((a,p)=>a+f(p),0);
  const xx=sum(p=>p.x*p.x),yy=sum(p=>p.y*p.y);
  let worst=0;
  const xy=sum(p=>p.x*p.x*p.y*p.y);
  const qx=p=>p.x*p.x-xx/samples.length,qy=p=>p.y*p.y-yy/samples.length;
  const norm=sum(p=>qx(p)**2),cross=sum(p=>qx(p)*qy(p));
  const fields=start.map((a,k)=>{
    const b=round(sum(p=>p.x*p.row[k])/xx/(hi-lo));
    const c=second?round(sum(p=>p.y*p.row[k])/yy/(v-u)):0;
    const d=second?0:round(2*(a+right[k]-2*grid.find(([s])=>s===.5)[2][k])/(hi-lo)**2);
    const candidates=[[0,0,0]];
    if(second) {
      // On the offset grid the two centered squares correlate slightly.
      // Solve their two normal equations together.
      const a=sum(p=>qx(p)*p.row[k]),z=sum(p=>qy(p)*p.row[k]);
      const den=norm*norm-cross*cross;
      candidates.push([round((a*norm-z*cross)/den/(hi-lo)**2),
        round(sum(p=>p.x*p.y*p.row[k])/xy/(hi-lo)/(v-u)),
        round((z*norm-a*cross)/den/(v-u)**2)]);
    } else if(d)candidates.push([d,0,0]);
    for(const [q,r,w] of candidates) {
      let low=Infinity,high=-Infinity,min=Infinity,max=-Infinity;
      for(const {dx,dy,row} of samples) {
        const z=dx*(b+q*dx+r*dy)+dy*(c+w*dy);
        low=Math.min(low,row[k]-z);
        high=Math.max(high,row[k]-z);
        min=Math.min(min,z);
        max=Math.max(max,z);
      }
      if(max-min>1)continue;
      const origin=round(Math.min(1-max,Math.max(-min,(low+high)/2)));
      const peak=255*Math.max(high-origin,origin-low);
      if(!(peak<=.075))continue;
      worst=Math.max(worst,peak);
      let text='';
      if(q||r) text+=' + '+x+'*('+b+(q?' + '+q+'*'+x:'')+(r?' + '+r+'*'+y:'')+')';
      else if(b) text+=' + '+x+'*'+b;
      if(w) text+=' + '+y+'*('+c+' + '+w+'*'+y+')';
      else if(c) text+=' + '+y+'*'+c;
      return text?'calc('+origin+text+')':origin;
    }
    skip('accuracy');
  });
  const stops=Array.from({length:5},(_,i)=>'color(srgb '+fields.slice(i*3,i*3+3).join(' ')+')');
  return {...path,value:stops.join(','),samples:grid.length,worst,knots:[5],animations:[],prelude:''};
}

const paint = /^(?:background|background-color|color|(?:border(?:-(?:top|right|bottom|left))?|outline|text-decoration|column-rule)-color|fill|stroke|stop-color|flood-color)$/i;

export function compilePaths(context) {
  const { css, paths, postcss, compile: build, opts, hashKey } = context;
  validate(paths);
  // Reuse a literal stop list across declarations and both passes of
  // this sheet. Fit a list separately from the color paths.
  const gradients = new Map();
  const replayGradient = (name, got) => {
    const { from, to, hue, target } = got.gradient;
    const key = JSON.stringify([from, to, hue, target]);
    if (gradients.has(key)) return gradients.get(key);
    const stops = context.fold(name, got);
    if (stops !== null) gradients.set(key, stops);
    return stops;
  };
  const compile = (source, options) => build(source, options, replayGradient);
  const original = compile(css, opts);
  const report = [];
  const fallback = () => ({ ...original, paths: report });
  if (original.refused.length || !original.calls || !opts.staticFold || !css.includes('var(')) return fallback();
  const root = postcss.parse(css, { from: opts.from });
  const busy = new Set(), owners = new Set(), repeated = new Set();
  root.walkRules(rule => {
    for (const sel of rule.selectors) {
      if (owners.has(sel)) repeated.add(sel);
      owners.add(sel);
    }
  });
  let motion = false;
  root.walkDecls(d => {
    if (/^(?:all|(?:-webkit-)?(?:animation|transition)(?:-|$))/i.test(d.prop)) motion = true;
    if (d.parent.type === 'rule' && Object.hasOwn(paths, d.prop) && /var\(|inherit|initial|unset/.test(d.value)) busy.add(d.prop);
  });
  const memo = new Map(), used = new Set();
  let extras = '';
  root.walkRules(rule => {
    const declarations = rule.nodes.filter(d => d.type === 'decl' && (paint.test(d.prop) || d.prop==='background-image' && d.value.includes('--gamut-fit-gradient(')) &&
      d.value.includes('--gamut-') && d.value.includes('var('));
    if (!declarations.length) return;
    const tracks = new Map();
    for (const d of declarations) {
      const entry = { selector: rule.selector, property: d.prop };
      report.push(entry);
      try {
        if (motion || rule.parent !== root || rule.selectors.some(sel => repeated.has(sel)) ||
            rule.nodes.some(n => n.type !== 'decl' && n.type !== 'comment')) skip('cascade');
        const expr = d.value.trim();
        // Require a single complete stop list. Keep the authored direction
        // and interpolation space. Do not rewrite layers, URLs or fallbacks.
        const grad=/^(linear-gradient\(\s*(?:(?:to right|in srgb|to bottom)\s*,\s*)?)(--gamut-fit-gradient\(.+\))\s*\)$/i.exec(expr);
        if(d.prop==='background-image' && !grad)skip('expression');
        function compileOne(expr) {
          let result = memo.get(expr);
          if (!result) {
            const plan = evaluator(grad?grad[2]:expr, context, !!grad);
            if (busy.has(plan.prop) || busy.has(plan.second) || busy.has(plan.third)) skip('control');
            const probe = compile((grad?'.p{background-image:':'.p{color:') + expr + '}', opts);
            if (probe.refused.length || !probe.calls) skip('open');
            const ruleTree = postcss.parse(probe.css);
            // The mapper has a plain input fallback and all its arithmetic
            // in the guarded rule. Count the latter on supporting engines.
            if (grad || plan.direct && ['--gamut-fit-screen','--gamut-palette-step'].includes(plan.names[0]))
              ruleTree.walkAtRules('supports', r => r.replaceWith(...r.nodes.slice()));
            const counts = expandedCounts(ruleTree, '.p');
            const { operands } = counts.total;
            const regCost = counts.rows.filter((r) => r.reg).length * 24;
            if (!plan.direct && budget.some(([weight, limit]) => operands * weight < 4 * limit)) skip('cost');
            const fitted = grad ? fitStops(plan) : plan.direct ? fitDirect(plan,expr,context) : fit(plan);
            const id = hashKey(JSON.stringify([expr, plan.lo, plan.hi])).slice(1);
            const code = plan.direct ? fitted : emit(fitted, id);
            if(grad)code.value=grad[1]+code.value+')';
            // Direct expressions pay for their emitted arithmetic, with no animation tracks.
            if (plan.direct && 4*tally(code.value).operands>operands+regCost) skip('direct-cost');
            if (!plan.direct && !code.animations.length) skip('constant');
            if (css.includes('gp' + id)) skip('collision');
            const cost = plan.direct ? bytes('.p{color:'+code.value+'}') : bytes(code.prelude + '.p{animation:' + code.animations.join(',') +
              ';animation-delay:' + code.delay + ';color:' + code.value + '}');
            if ((plan.second && cost>(plan.third?2000:1500)) || cost >= bytes(probe.css)) skip('size');
            result = { ...fitted, ...code, id, operands };
            memo.set(expr, result);
          }
          return result;
        }
        const pair=context.themeBranches(expr);
        let result;
        if (pair) {
          const [a,b]=pair.map(compileOne);
          if (!a.direct || !b.direct || a.prop!==b.prop || a.second!==b.second || a.third!==b.third || a.contrast || b.contrast) skip('scheme');
          result={...a,value:'light-dark('+a.value+','+b.value+')',knots:[a.knots,b.knots],samples:a.samples+b.samples,
            worst:Math.max(a.worst,b.worst),operands:a.operands+b.operands};
        } else result=compileOne(expr);
        // A nonfinite token inside a relative channel may survive every
        // nested clamp. Resolve a number first, then bound the result.
        if (context.guardPaths === true) {
          const props = [result.prop, result.second, result.third].filter(Boolean);
          const aliases = props.map((prop, i) => {
            const [lo, hi] = paths[prop];
            const key = '--gamut--gp' + result.id + '-' + i;
            return { prop, lo, hi, key };
          });
          const guard = value => {
            if (!value) return value;
            for (const { prop, key, lo, hi } of aliases) {
              value = value.replaceAll('var(' + prop + ')', 'clamp(' + lo + ',var(' + key + '),' + hi + ')')
                .replaceAll('style(' + prop + ' ', 'style(' + key + ' ');
            }
            return value;
          };
          if (!tracks.has(result.id)) {
            for (const { prop, key } of aliases) d.before({ prop: key, value: 'var(' + prop + ')' });
          }
          result = { ...result, value: guard(result.value), fastValue: guard(result.fastValue),
            delay: guard(result.delay), prelude: result.prelude + aliases.map(({ key, lo }) =>
              '@property ' + key + '{syntax:"<number>";inherits:false;initial-value:' + lo + '}').join('') };
        }
        tracks.set(result.id, result);
        d.value = result.value;
        if(!pair && result.fastValue && d===rule.last) {
          const alt=rule.clone({nodes:[]});
          alt.append(d.clone({value:result.fastValue}));
          rule.after(postcss.atRule({name:'supports',params:'(color:if(style(--x < 1):red;else:blue))'}).append(alt));
          entry.segments=result.segments;
        }
        Object.assign(entry, { input: result.prop, ...(result.second && {inputs:[result.prop,result.second,...(result.third?[result.third]:[])]}), calls: result.names, knots: result.knots ?? result.curves.map(c => c.length),
          operands: result.operands, samples: result.samples, ...(result.contrast ? {flip:result.flip,contrast:result.goal} : {maxError255:result.worst}), reason: 'compiled' });
      } catch (e) {
        if (!(e instanceof Decline)) throw e;
        entry.reason = e.message;
      }
    }
    if (!tracks.size) return;
    const animations = [], delays = [];
    for (const item of tracks.values()) {
      if (!used.has(item.id)) { used.add(item.id); extras += item.prelude; }
      animations.push(...item.animations);
      delays.push(...item.animations.map(() => item.delay));
    }
    if (!animations.length) return;
    rule.append({ prop: 'animation', value: animations.join(',') });
    rule.append({ prop: 'animation-delay', value: new Set(delays).size === 1 ? delays[0] : delays.join(',') });
  });
  if (!used.size) return fallback();
  const built = compile(root.toString(), opts);
  const output = built.css + '\n' + extras;
  if (built.refused.length || Buffer.byteLength(output) >= Buffer.byteLength(original.css) || bytes(output) >= bytes(original.css)) {
    for (const r of report) if (r.reason === 'compiled') r.reason = 'sheet-size';
    return fallback();
  }
  return { ...built, css: output, paths: report, by: original.by, calls: original.calls,
    bytes: { in: css.length, out: output.length } };
}

// One literal swatch and two sliders. Fit the three public reads against
// the same separation samples. Keep all of them live if even one fails,
// especially across the kink where the total ink constraint becomes active.
export function pressSurfaces(o, paths) {
  validate(paths);
  const fields=['gcr','tac'].map((key,i)=>{
    const prop=typeof o[key]==='string' && /^var\((--[\w-]+)\)$/.exec(o[key])?.[1];
    const range=prop && Object.hasOwn(paths,prop) && paths[prop];
    const [lo,hi]=i ? [.5,4] : [0,1];
    if (!range || range[0]<lo || range[1]>hi || prop.startsWith('--gamut-'))
      throw TypeError('Expected a declared '+key+' variable within '+lo+' to '+hi);
    return {prop,range};
  });
  const [{prop,range:[lo,hi]},{prop:second,range:secondRange}]=fields;
  if (prop===second) throw TypeError('Expected independent ink controls');
  const input=o.input.slice(1).match(/../g).map(b=>parseInt(b,16)/255)
    .map(v=>v<=.04045 ? v/12.92 : ((v+.055)/1.055)**2.4);
  const samples=new Map();
  function sample(x,y) {
    const key=x+' '+y;
    if (!samples.has(key)) {
      const gcr=lo+x*(hi-lo), tac=secondRange[0]+y*(secondRange[1]-secondRange[0]);
      const {lin,cmyk,sum}=solveSoftProofJs(input,{...o,gcr,tac,exact:false});
      // The solver caps ink exactly. Leave a reserve larger than the
      // four channel errors. Never approximate an active constraint.
      if (!(tac-sum>.005)) skip('ink-limit');
      samples.set(key,[lin,cmyk.slice(0,3),[cmyk[3],sum,0]]);
    }
    return samples.get(key);
  }
  try {
    const parts=axes.map(k=>surface({prop,lo,hi,second,secondRange,
      at:(x,y)=>({space:'srgb-linear',rgb:sample(x,y)[k]})}, k ? .024 : .08).value);
    if (bytes(parts.join(' '))>1500) return;
    return {proof:parts[0],cmy:parts[1],black:parts[2],tvi:PRESS_PROFILES[o.press].tvi};
  } catch(e) {
    if (!(e instanceof Decline)) throw e;
  }
}
