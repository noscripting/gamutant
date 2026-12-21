// Compose live calls in linear sRGB. Each pending output is a real, usable
// color. Only its immediate consumer in this declaration may replace it.
// An unknown operation therefore ends the proof without undoing any work.
import { MACHADO_MATRICES } from './common.mjs';
import { evalAdaptJs } from './adapt.mjs';
import { SPECTRAL_31_BASIS, SPECTRAL_31_METAMERS, evalSpectral31Js } from './spectral-31.mjs';

const I = [[1,0,0],[0,1,0],[0,0,1]];
const dot = (r,x) => r[0]*x[0] + r[1]*x[1] + r[2]*x[2];
const num = s => /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(s) ? Number(s) : NaN;
const opaque = s => /^(?:#(?:[\da-f]{3}|[\da-f]{6})|white|black)$/i.test(s);
const round = x => String(+x.toFixed(10));
const expr = row => 'calc(' + row.map((v,i) => 'rgb'[i] + '*' + round(v)).join(' + ') + ')';
const registered = (name, inherit) => '@property ' + name +
  "{syntax:'<color>';inherits:" + inherit + ";initial-value:transparent}";
const transpose = m => I.map((_,i) => m.map(col => col[i]));
const responses = new Map();
function light(lamp) {
  if (!responses.has(lamp)) responses.set(lamp, transpose(SPECTRAL_31_BASIS.map(col =>
    evalSpectral31Js(col,{illuminant:lamp}).lin)));
  return responses.get(lamp);
}

// Outside the cube the 31 clamps matter. Equal rows still clip at
// exactly the same value. Integrate their indicator spectra once, then
// evaluate four banks of three distinct clamps. Push later matrices
// into the weights, never across the actual clamp.
const banksByLight = new Map();
export function clippedResponse(lamp) {
  if (banksByLight.has(lamp)) return banksByLight.get(lamp);
  const groups = new Map();
  for (let i=0; i<31; ++i) {
    const row = SPECTRAL_31_BASIS.map(col=>col[i]), key = row.join();
    if (!groups.has(key)) groups.set(key,{row, mask:Array(31).fill(0)});
    groups.get(key).mask[i] = 1;
  }
  const bankCount = groups.size / 3;
  if (groups.size % 3 !== 0 || (bankCount !== 2 && bankCount !== 4)) return null;
  const lanes = [...groups.values()].map(({row,mask})=>({
    row, weights:evalSpectral31Js(mask,{illuminant:lamp}).lin,
  }));
  const banks = [];
  for (let i=0;i<groups.size;i+=3) {
    const rows = lanes.slice(i,i+3);
    const clamp = rows.map(({row})=>'clamp(0,'+row.flatMap((v,j)=>
      v===0 ? [] : ['rgb'[j]+(v===1?'':'*'+v)]).join(' + ')+',1)');
    banks.push({ clamp:clamp.join(' '), matrix:transpose(rows.map(({weights})=>weights.map(v=>bankCount*v))) });
  }
  banksByLight.set(lamp,banks);
  return banks;
}

// Keep correlation through *every* matrix. Subdivide the source interval,
// never the intermediate RGB box. No branch or subdivision reaches the CSS.
function prove(chain, test) {
  if (chain.banks) return false;
  for (let n = chain.pieces; n <= (chain.domain.fixedBox ? 1 : 16); n *= 2) {
    const points = chain.domain.points(n);
    if (!chain.domain.fallback) points.push(chain.missing);
    if (points.every(test)) {
      chain.pieces = n;
      return true;
    }
  }
  return false;
}
const inside = v => v > .001 && v < .999;
function fits(chain, targets, lib) {
  const m = lib.mm(lib.xyz,chain.matrix);
  return prove(chain, x => {
    const xyz = lib.mv(m,x);
    return targets.every(t => lib.target(xyz,t).every(inside));
  });
}

// Two different mappers can ask for the very same linear light. Keep
// that intermediate only once a second consumer actually needs it.
// Each distinct encoding still ends in its own typed color property.
function shareMatrix(cache,rule,chain,st) {
  if (chain.source || chain.banks || chain.add.length!==2 || chain.add[0][0]!==chain.pin) return;
  const input = chain.add[0][1], pin = cache.pins.get(input);
  if (pin) {
    chain.output[1] = chain.output[1].replace('var('+chain.pin+')','var('+pin+')');
    chain.pin = pin;
    st.props = st.props.filter(p=>p!==chain.props[0]);
    st.add = [chain.output];
  } else cache.pins.set(input,chain.pin);
  const base = linearValue(chain), value = chain.output[1];
  const hit = cache.forms.get(value);
  if (hit) return hit;
  cache.forms.set(value,chain.rep);
  const first = cache.bases.get(base);
  if (!first) {
    cache.bases.set(base,{prop:chain.output[0],ref:value===base?chain.rep:null});
    return;
  }
  if (!first.ref) {
    if (value===base) first.ref = chain.rep;
    else {
      const slot = chain.output[0].replace('--gamut-out_','--gamut--linear_');
      st.add.unshift([slot,base]);
      st.props.push(registered(slot,false));
      first.ref = 'var('+slot+')';
      cache.forms.set(base,first.ref);
    }
    const decl = rule.nodes.find(n=>n.prop===first.prop);
    decl.value = decl.value.replace(base,first.ref);
  }
  if (value!==base) chain.output[1] = value.replace(base,first.ref);
  st.dDeduped += st.dCalls-1;
}

// A public custom property may be overridden later. Reuse the private
// result itself, never another user's property or a neighboring definition.
function shareResult(ctx,d,st) {
  const chain = st.chains.get(st.value), rule = d.parent;
  if (!chain || st.dFolded || st.add.length!==chain.add.length ||
      st.add.some(pair=>!chain.add.includes(pair))) return false;
  const local = ctx.chainResults ??= new WeakMap();
  if (!local.has(rule)) local.set(rule,{values:new Map(),pins:new Map(),bases:new Map(),forms:new Map()});
  const cache = local.get(rule);
  const hit = cache.values.get(d.value) ?? shareMatrix(cache,rule,chain,st);
  if (hit) {
    cache.values.set(d.value,hit);
    d.value = hit;
    return true;
  }
  cache.values.set(d.value,chain.rep);

  // Only cross rule boundaries for consecutive, equally specific
  // classes with one paint and ordinary local inputs. The authored
  // inputs stay exactly where they were, including their importance.
  if (rule.parent?.type!=='root' || !/^\.[a-z_][\w-]*$/i.test(rule.selector) ||
      d.prop.startsWith('--')) return false;
  const inputs = rule.nodes.filter(n=>n!==d);
  if (inputs.some(n=>n.type!=='decl' || !/^--(?!gamut-)/.test(n.prop) ||
      n.value.includes('--gamut-'))) return false;

  // An indexed family may also vary the input name. Only abstract
  // one read, in the source pin, with the same fallback throughout.
  let arg;
  if (chain.add.length===2 && chain.add[0][0]===chain.pin) {
    const match = [...d.value.matchAll(/var\((--[a-zA-Z_][\w-]*?\d+)(?=[,)])/g)];
    if (match.length===1 && chain.add[0][1].includes(match[0][0]) &&
        d.value.indexOf(match[0][0])===match[0].index) arg=match[0][1];
  }
  const key = JSON.stringify([d.prop,d.important,arg?
    d.value.replace('var('+arg,'var('+arg.replace(/\d+$/,'#')):d.value]);
  const prev = ctx.run;
  const entry = {d,rule,inputs,arg};
  if (prev?.key===key && prev.entries.at(-1).rule===rule.prev()) {
    prev.entries.push(entry);
    if (prev.entries.length===2) (ctx.groups??=[]).push(prev);
    return true;
  }
  ctx.run = {key,entries:[entry],pin:chain.pin};
  ctx.finishChains = finishChains;
  return false;
}

function finishChains(ctx) {
  for (const {entries,pin} of ctx.groups??[]) {
    const [first] = entries;
    const varying = entries.some(e=>e.arg!==first.arg);
    const slot = pin.replace('--pin_','--arg_');
    const group = first.rule.clone({nodes:[],selector:entries.map(e=>e.rule.selector).join(',')});
    entries.at(-1).rule.after(group);
    for (const node of [...first.rule.nodes]) {
      if (first.inputs.includes(node)) continue;
      if (varying && node.prop===pin) node.value=node.value.replace('var('+first.arg,'var('+slot);
      group.append(node);
    }
    for (const e of entries) {
      if (e!==first) e.d.remove();
      if (varying) e.rule.append({prop:slot,value:'var('+e.arg+')'});
      if (!e.rule.nodes.length) e.rule.remove();
    }
  }
}

function start(input, st, scope, lib, domain, banks) {
  const k = scope + ++st.sid;
  const raw = '--gamut-in_' + k, pin = '--gamut--pin_' + k, out = '--gamut-out_' + k;
  // Missing var() uses the original spectral fallback. A bad substitution
  // makes the pin transparent. The first spectral stage forces alpha to 1.
  const read = domain.fallback ? input : 'var(' + raw + ',#808080)';
  const source = domain.hue ? 'oklch(from ' + read + ' l c calc(h))' : read;
  const output = [out,''];
  const add = [...(domain.fallback ? [] : [[raw,input]]), [pin,source],output];
  const props = [registered(pin,false),registered(out,true)];
  st.add.push(...add);
  st.props.push(...props);
  const chain = { domain, pieces:1, missing:Array(3).fill(lib.linear(128/255)),
    input, output, add, props, pin, rep:'var(' + out + ')', matrix:I, banks, mm:lib.mm, opaque:true };
  st.shareResult = shareResult;
  (st.chains ??= new Map()).set(chain.rep,chain);
  return chain;
}
function discard(st, chain) {
  st.add = st.add.filter(pair => !chain.add.includes(pair));
  st.props = st.props.filter(p => !chain.props.includes(p));
  st.chains.delete(chain.rep);
}
export function linearValue(chain) {
  const input = 'var(' + chain.pin + ')';
  const apply = (src,rows) => 'color(from ' + src + ' srgb-linear ' + rows.map(expr).join(' ') + (chain.opaque?'/1)':')');
  let value;
  if (chain.banks) {
    const parts = chain.banks.map(bank =>
      apply('color(from '+input+' srgb-linear '+bank.clamp+'/1)',chain.mm(chain.matrix,bank.matrix)));
    const pair = (x,y) => 'color-mix(in srgb-linear,' + x + ',' + y + ')';
    value = parts.length === 2 ? pair(parts[0],parts[1]) : pair(pair(parts[0],parts[1]),pair(parts[2],parts[3]));
  } else if (chain.source && chain.matrix===I) value = chain.source;
  else value = apply(chain.source ?? input,chain.matrix);
  return value;
}
function render(chain, space = 'srgb-linear') {
  let value = linearValue(chain);
  if (space !== 'srgb-linear')
    value = 'color(from ' + value + ' ' + space + (space === 'xyz-d65' ? ' x y z)' : ' r g b)');
  chain.output[1] = value;
  return chain.rep;
}

// At a live interpolation the result belongs to the convex hull of
// both endpoint sets. Restart the proof in that hull. Never materialize
// the Cartesian product of branches, or forget a missing-input fallback.
function vertices(chain,lib,n=chain.pieces) {
  const points = chain.domain.points(Math.max(n,chain.pieces));
  if (!chain.domain.fallback) points.push(chain.missing);
  return points.map(x=>lib.mv(chain.matrix,x));
}
function rebase(chain,source,points) {
  chain.domain = { fixedBox:true, fallback:true, points:()=>points };
  chain.pieces = 1;
  chain.source = source;
  chain.matrix = I;
  return render(chain);
}
// A tree of linear mixtures lives inside the convex hull of its leaves.
// Refine the *original* live inputs as needed. No Cartesian product of
// weights, and no intermediate axis-aligned box that loses correlation.
function blendTree(input,st,lib,allowMissing) {
  const leaves = new Set();
  const visit = s => {
    const leaf = st.chains.get(s);
    if (leaf) {
      if (!leaf.opaque || leaf.banks || leaf.proven || leaves.has(leaf)) return false;
      leaves.add(leaf);
      return true;
    }
    const body = /^color-mix\(\s*in\s+(?:srgb-linear|xyz(?:-d65)?)\s*,(.*)\)$/is.exec(s)?.[1];
    if (!body) return false;
    const args = lib.cut(body,',').map(x=>lib.cut(x,' '));
    if (args.length!==2 || args.some(x=>!x.length || x.length>2)) return false;
    const weights = args.flatMap(p=>p.slice(1));
    if (weights.length>1) return false;
    if (weights.length) {
      const weight = weights[0];
      if (!/^clamp\(\s*0%\s*,\s*var\(\s*--[\w-]+\s*,\s*(?:\d+(?:\.\d+)?|\.\d+)%\s*\)\s*,\s*100%\s*\)$/i.test(weight) &&
          !(allowMissing && /^clamp\(\s*0%\s*,\s*var\(\s*--[\w-]+\s*\)\s*,\s*100%\s*\)$/i.test(weight)) &&
          !(/^(?:\d+(?:\.\d+)?|\.\d+)%$/.test(weight) && parseFloat(weight)<=100)) return false;
    }
    return args.every(([color])=>visit(color));
  };
  return visit(input) ? [...leaves] : null;
}

function blendConsumer(input,name,got,st,scope,lib,inputs) {
  const mapping = got.fit || ['--gamut-cam16-fit','--gamut-ciede2000-fit','--gamut-minde-3d'].includes(name);
  const leaves = blendTree(input,st,lib,mapping);
  if (!leaves) return null;
  const lamp = name==='--gamut-spectral-31' && got.meta.illuminant;
  const adapt = name==='--gamut-adapt' && got.meta.from && got.meta.to;
  const observer = name==='--gamut-cvd-sim' && got.meta.cvd;
  const text = name==='--gamut-contrast-color' || name==='contrast-color' || name==='--gamut-readable-text';
  if (lamp && (lamp==='kelvin' || got.set.slice(1).some(([,s])=>num(s)!==0))) return null;
  const domain = {
    fallback:true, fixedBox:leaves.every(c=>c.domain.fixedBox),
    points:n=>leaves.flatMap(c=>vertices(c,lib,n)),
  };
  const proof = {matrix:I,domain,pieces:1};
  if (lamp && !prove(proof,x=>x.every(inside))) return null;
  if (text) {
    const choice = name==='--gamut-readable-text' ? readable(proof,inputs,lib) : winner(proof,inputs,lib);
    if (!choice) return null;
    for (const c of leaves) discard(st,c);
    st.dFolded++;
    return choice;
  }

  // Keep unsupported consumers and failed proofs transactional. A leaf
  // reused through another expression keeps its own registered boundary.
  const first = leaves.find(c=>!c.source);
  if (!first) {
    // Both sides already own a registered result (for example two
    // independently lit mixtures). Preserve those boundaries. A new
    // pin reads the outer mix once and starts the next calculation.
    const joined = start(input,st,scope,lib,domain,null);
    joined.pieces = proof.pieces;
    if (lamp) {
      joined.matrix = light(lamp);
      return render(joined);
    }
    joined.opaque = false;
    const rep = step(joined,name,got,inputs,st,lib,adapt,observer);
    if (!rep) discard(st,joined);
    return rep;
  }
  // Lighting distributes over a linear mix only after the no-clamp
  // proof above. Compose it with each existing matrix to pay no extra
  // dot products, while preserving the browser's mix and its weights.
  const distribute = lamp && leaves.every(c=>!c.source);
  const pins = new Map(), pending = new Map();
  for (const leaf of leaves) {
    if (leaf.source) continue;
    const pin = pins.get(leaf.input) ?? leaf.pin;
    pins.set(leaf.input,pin);
    const matrix = distribute ? lib.mm(light(lamp),leaf.matrix) : leaf.matrix;
    pending.set(leaf.rep,linearValue({...leaf,pin,matrix}));
  }
  const source = input.replace(/var\(--gamut-out_[\w-]+\)/g,ref=>pending.get(ref)??ref);
  const joined = {...first,...proof,source,output:[first.output[0],''],opaque:false,mayInvalidate:true};
  if (lamp) {
    // The native mix may be invalid even with opaque leaves. Read its
    // non-inheriting pin before lighting turns transparent black opaque.
    const pin = first.pin.replace('--pin_','--mix_');
    const pair = [pin,source], reg = registered(pin,false);
    joined.pin = pin;
    if (distribute) {
      joined.domain = {...domain,points:n=>domain.points(n).map(x=>lib.mv(light(lamp),x))};
      joined.source = 'color(from var('+pin+') srgb-linear r g b/1)';
    } else {
      joined.matrix = light(lamp);
      joined.source = 'var('+pin+')';
    }
    joined.opaque = true;
    joined.mayInvalidate = false;
    joined.add = [...first.add,pair];
    joined.props = [...first.props,reg];
    st.add.push(pair);
    st.props.push(reg);
    render(joined);
  } else if (!step(joined,name,got,inputs,st,lib,adapt,observer)) return null;

  for (const leaf of leaves) {
    if (leaf===first || leaf.source) continue;
    const keep = pins.get(leaf.input)===leaf.pin;
    discard(st,leaf);
    if (keep) {
      const add = leaf.add.filter(p=>p!==leaf.output);
      const props = leaf.props.slice(0,1);
      st.add.push(...add);
      st.props.push(...props);
      joined.add.push(...add);
      joined.props.push(...props);
    }
  }
  first.output[1] = joined.output[1];
  joined.output = first.output;
  st.chains.set(joined.rep,joined);
  return joined.rep;
}

function severity(chain,raw,type,lib) {
  if (chain.liveSeverity) return null;
  if (chain.banks || !/^var\(\s*--[\w-]+\s*(?:,\s*[+-]?(?:\d+\.?\d*|\.\d+)\s*)?\)$/i.test(raw)) return null;
  const m = MACHADO_MATRICES[type], xs = vertices(chain,lib);
  if (xs.length>256) return null;
  const points = xs.concat(xs.map(x=>lib.mv(m,x)));
  if (!points.every(x=>x.every(inside))) return null;
  const weight = chain.pin.replace(/--(?:pin|mix)_/, '--sev_');
  // Keep the same relative channel context and fallback as cvdRows.
  const w = raw.includes(',') ? raw : 'var('+weight+',1)';
  const rows = m.map((row,i)=>'calc('+'rgb'[i]+' + clamp(0,'+w+',1)*('+
    row.map((v,j)=>'rgb'[j]+'*'+round(v-I[i][j])).join(' + ')+'))');
  const base = chain.source || chain.matrix!==I ? linearValue(chain) : 'var('+chain.pin+')';
  return {value:'color(from '+base+' srgb-linear '+rows.join(' ')+')',weight:w===raw?null:weight,points};
}

function mapper(chain, name, got, st, lib) {
  const fit = got.fit, cam = name === '--gamut-cam16-fit';
  if (fit ? fit.method !== 'css' : got.set?.length !== 1 ||
      !(cam || name === '--gamut-ciede2000-fit' || name === '--gamut-minde-3d')) return null;
  const screen = fit?.target === 'screen';
  const targets = screen ? ['srgb','display-p3','rec2020'] : fit ? [fit.target] : lib.profiles;
  if (!chain.proven && !fits(chain,targets,lib)) return null;
  const prop = screen ? '--gamut--range-screen' : cam ? '--gamut--ptgt' : null;
  if (prop) {
    st.props.push(...lib.profileTgtProps(prop,screen));
    if (!screen) st.profileTgtProps.add(prop);
  }
  return render(chain,prop ? 'var(' + prop + ')' : fit?.target);
}

// The ratio to a fixed candidate is monotone on either side of the
// candidate. For the maximum, only the two extreme luminances compete.
// Require separation at the threshold, even for a one-ulp near tie.
function winner(chain, inputs, lib) {
  const colors = [...inputs].filter(([p])=>p.startsWith('--gamut-try-')).map(([,s])=>s);
  if (!colors.length) colors.push('white','black');
  if (!colors.every(opaque)) return null;
  const ratio = num(inputs.get('--gamut-ratio') ?? '0');
  if (!Number.isFinite(ratio) || ratio < 0 || ratio > 21) return null;
  if (inputs.has('--gamut-ratio') && ratio <= 1) return colors[0];
  const y = s => lib.parse(s).xyz65[1] + .05;
  const row = lib.mm(lib.xyz,chain.matrix)[1];
  const all = fn => fn(.05) && prove(chain,x => fn(Math.max(0,dot(row,x)) + .05));
  if (ratio > 0) {
    // A previous candidate must fail everywhere, including between
    // vertices. Its failure set is a single interval. Passing needs one
    // common side of the interval, or we keep the runtime selection.
    for (const c of [...colors,'white','black']) {
      const lo = y(c)/ratio, hi = y(c)*ratio;
      if (all(b => b < lo - .001) || all(b => b > hi + .001)) return c;
      if (!all(b => b > lo + .001 && b < hi - .001)) return null;
    }
    return null;
  }
  // Prove strict dominance over every other literal (including close
  // runners-up in the same direction). Equal colors preserve source order.
  const light = colors.reduce((best,c)=>y(c)>y(best)?c:best);
  const others = colors.filter(c=>c!==light);
  if (!others.length) return light;
  const ys = others.map(y);
  return y(light) - Math.max(...ys) > .001 &&
    all(b => b < Math.sqrt(y(light)*Math.min(...ys)) - .001) ? light : null;
}

// Quantization before readable-text is in the screen's encoding. Each
// channel's half-code error in linear light is below .005 on these three
// transfer curves. Test every screen, with room for that error and the
// larger of the wide-screen ratio margins.
function readable(chain, inputs, lib) {
  const seed = inputs.get('--gamut-readable-from');
  const ratio = num(inputs.get('--gamut-ratio') ?? '4.5');
  if (!opaque(seed) || inputs.has('--gamut-readable-to') || !(ratio>=1)) return null;
  const spaces = ['srgb','display-p3','rec2020'];
  const m = lib.mm(lib.xyz,chain.matrix);
  const y = lib.parse(seed).xyz65[1];
  if (!fits(chain,spaces,lib)) return null;
  return prove(chain,x=>(y + .049) > (dot(m[1],x) + .056)*ratio*1.009) ? seed : null;
}

// A fixed reflectance plus three bounded metamer coordinates is affine
// until a band clips. Check each band at the extrema of the whole box.
// A bad control makes the original registered color black, not the seed.
function metamerBounds(s,cut) {
  const k = num(s);
  if (Number.isFinite(k)) return [k,k];
  const body = /^clamp\((.*)\)$/i.exec(s)?.[1], p = body && cut(body,',');
  if (p?.length!==3 || !/^var\(\s*--[\w-]+\s*,\s*[+-]?(?:\d+\.?\d*|\.\d+)\s*\)$/i.test(p[1])) return null;
  const a = num(p[0]), b = num(p[2]);
  if (!(a<=b && a>=-1 && b<=1)) return null;
  return [Math.min(0,a),Math.max(0,b)];
}

// At a bad percentage the input is black. With |m| <= 1 no shifted
// band reaches the upper clamp. max(0,D*m) is linear on each cone cut
// out by the twelve D rows and the coordinate planes. The intersection
// of any two bounding planes gives a possible extreme ray. A positive
// response on *all* allowed rays proves the lower bound for their sums.
// Bound the upper end separately by summing positive band contributions.
const cross = ([x,y,z],[a,b,c])=>[y*c-z*b,z*a-x*c,x*b-y*a];
const directions = SPECTRAL_31_BASIS[0].map((_,i)=>SPECTRAL_31_METAMERS.map(c=>c[i]));
const planes = [...I,...directions.filter(d=>d.some(Boolean))];
const axes = planes.flatMap((a,i)=>planes.slice(i+1).flatMap(b=>{
  const r = cross(a,b), length = Math.max(...r.map(Math.abs));
  if (!length) return [];
  return [r.map(v=>v/length),r.map(v=>-v/length)];
}));
function spectralRange(domain,bounds,integrate,lib) {
  const zero = bounds.every(pair=>pair[0]===0 && pair[1]===0);
  if (zero || bounds.some(([a,b])=>a>0 || b<0 || a< -1 || b>1)) return null;
  const profiles = v=>lib.profiles.flatMap(t=>lib.target(lib.mv(lib.xyz,v),t));
  const maximum = directions.map(d=>d.reduce((s,v,j)=>s+Math.max(v*bounds[j][0],v*bounds[j][1]),0));
  if (maximum.some(v=>v>=.999)) return null;
  for (const r of axes) {
    if (!r.every((v,j)=>!v || (v>0?bounds[j][1]>0:bounds[j][0]<0))) continue;
    const response = integrate(directions.map(d=>Math.max(0,dot(d,r))));
    if (!profiles(response).every(v=>v>.0001)) return null;
  }
  const upper = profiles([0,0,0]);
  for (const [i,v] of maximum.entries()) if (v>0) {
    profiles(integrate(maximum.map((_,j)=>i===j?v:0))).forEach((x,k)=>upper[k]+=Math.max(x,0));
  }
  if (!upper.every(v=>v<.999)) return null;
  const box = Array.from({length:8},(_,i)=>bounds.map((b,j)=>b[i>>j&1]));
  const seeds = domain.points(1);
  const terms = box.flatMap(m=>seeds.map(x=>directions.map((d,i)=>
    dot(SPECTRAL_31_BASIS.map(c=>c[i]),x)+dot(d,m))));
  const points = terms.map(integrate);
  if (terms.every(b=>b.every(inside))) return points.every(p=>profiles(p).every(inside)) ? 'affine' : null;
  // The black-input proof above still covers an invalid percentage.
  // With a valid percentage some bands may need a correction as well.
  const residuals = corrections(terms,integrate);
  return correctionsFit(points,residuals,lib) ? 'clipped' : null;
}

// With one live mode the invalid response has just two slopes. Carry
// the valid-source bit at .5 or 1 in alpha. Keep m in a signed RGB
// channel, including on engines that round a registered alpha.
function singleMode(pin,controls,j,integrate) {
  const m = 'rgb'[j], d = SPECTRAL_31_METAMERS[j];
  const pos = integrate(d.map(x=>Math.max(0,x))), neg = integrate(d.map(x=>Math.max(0,-x)));
  const base = transpose(SPECTRAL_31_BASIS.map(integrate)).map(row=>expr(row.map(v=>2*v)));
  const rgb = 'color(from var('+pin+') srgb-linear '+base.join(' ')+'/1)';
  const bit = 'color(from var('+pin+') srgb-linear none none none/calc(alpha*.5 + .5))';
  const raw = 'color(from '+controls+' srgb-linear r g b/none)';
  const packed = 'color-mix(in srgb-linear,'+raw+','+bit+')';
  const rows = pos.map((p,i)=>'calc('+m+'*'+round(2*(p-neg[i]))+
    ' + (1 - alpha)*(max(0,'+m+')*'+round(4*neg[i])+' + max(0,-1*'+m+')*'+round(4*p)+'))');
  return 'color-mix(in srgb-linear,'+rgb+',color(from '+packed+' srgb-linear '+rows.join(' ')+'/1))';
}

// Each clipped wavelength contributes a scalar correction at each end.
// Keep the common affine response correlated across the shift corners.
function corrections(terms,integrate) {
  const residuals = [];
  for (const [i,d] of directions.entries()) {
    const ys = terms.map(row=>row[i]);
    for (const amount of [Math.min(0,...ys), Math.max(0,Math.max(...ys)-1)]) {
      if (amount) residuals.push({d,i,amount,weights:integrate(directions.map((_,j)=>+(i===j)))});
    }
  }
  return residuals;
}
function correctionsFit(points,residuals,lib) {
  for (const t of lib.profiles) {
    const project = x=>lib.target(lib.mv(lib.xyz,x),t);
    const deltas = residuals.map(r=>project(r.weights).map(v=>v*r.amount));
    for (const p of points) if (!project(p).every((v,k)=>
      v-deltas.reduce((s,r)=>s+Math.max(0,r[k]),0)>.001 &&
      v-deltas.reduce((s,r)=>s+Math.min(0,r[k]),0)<.999)) return false;
  }
  return true;
}
function clippedSeed(controls,seed,box,bias,matrix,points,integrate,st,scope,lib) {
  const terms = box.map(m=>directions.map((d,i)=>seed[i]+dot(d,m)));
  const residuals = corrections(terms,integrate);
  if (!residuals.length || !correctionsFit(points,residuals,lib)) return null;
  const chain = start(controls,st,scope,lib,{fallback:true},null);
  const raw = 'var('+chain.pin+')';
  const color = (src,rows)=>'color(from '+src+' srgb-linear '+rows.join(' ')+'/1)';
  const affine = (row,b)=>expr(row).slice(0,-1)+' + alpha*'+round(b)+')';
  // A bad control zeros the typed pin, including alpha. Both terms
  // then vanish together. Each mix halves the prior terms.
  const groups = Math.ceil(residuals.length/3);
  const scale = 2**groups;
  let source = color(raw,matrix.map((row,k)=>affine(row.map(v=>v*scale),bias[k]*scale)));
  for (let i=0;i<groups;i++) {
    const group = residuals.slice(3*i,3*i+3);
    const lanes = group.map(r=>(r.amount<0?'min':'max')+'(0,'+affine(r.d,seed[r.i]-(r.amount>0?1:0))+')');
    while (lanes.length<3) lanes.push('0');
    const weights = I.map((_,k)=>I.map((_,j)=>-(group[j]?.weights[k]??0)*2**(groups-i)));
    const correction = color(color(raw,lanes),weights.map(expr));
    source = 'color-mix(in srgb-linear,'+source+','+correction+')';
  }
  chain.source = source;
  chain.proven = true;
  return render(chain);
}

function metamer(input,inputs,lamp,st,scope,lib) {
  const shifts = [1,2,3].map(i=>inputs.get('--gamut-metamer-'+i) ?? '0');
  const bounds = shifts.map(s=>metamerBounds(s,lib.cut));
  if (bounds.some(b=>!b) || !shifts.some(s=>/var\(/.test(s))) return null;
  const controls = 'color(srgb-linear '+shifts.join(' ')+')';
  const integrate = col => evalSpectral31Js(col,{illuminant:lamp}).lin;
  if (opaque(input)) {
    const x = lib.parse(input).coords.map(v=>lib.linear(v));
    const box = Array.from({length:8},(_,i)=>bounds.map((b,j)=>b[i>>j&1]));
    const seed = SPECTRAL_31_BASIS[0].map((_,i)=>dot(SPECTRAL_31_BASIS.map(c=>c[i]),x));
    const bias = integrate(seed), matrix = transpose(SPECTRAL_31_METAMERS.map(integrate));
    const points = box.map(y=>bias.map((v,i)=>v+dot(matrix[i],y)));
    if (!seed.every((v,i)=>box.every(y=>inside(v+dot(directions[i],y)))))
      return clippedSeed(controls,seed,box,bias,matrix,points,integrate,st,scope,lib);
    const chain = start(controls,st,scope,lib,{fallback:true},null);
    const rows = matrix.map((r,i)=>expr(r).slice(0,-1)+' + alpha*'+round(bias[i])+')');
    return rebase(chain,'color(from var('+chain.pin+') srgb-linear '+rows.join(' ')+'/1)',points);
  }
  // A bad mix percentage turns the input into black BEFORE the offsets.
  // Those twelve bands still need clamps even if all valid mixes fit.
  // Integrate the other nineteen together. The four shifted triples
  // share a channel each and receive independent signed corrections.
  const domain = /^color-mix\(/i.test(input) && lib.domain(input);
  if (!domain?.fallback) return null;
  const proven = spectralRange(domain,bounds,integrate,lib);
  const active = bounds.flatMap(([a,b],j)=>a===0 && b===0 ? [] : [j]);
  const shifted = SPECTRAL_31_BASIS[0].map((_,i)=>SPECTRAL_31_METAMERS.some(c=>c[i]!==0));
  const indices = shifted.flatMap((v,i)=>v?[i]:[]);
  const triples = [];
  for (let i=0;i<indices.length;i+=3) {
    const ids = indices.slice(i,i+3);
    const j = SPECTRAL_31_BASIS.findIndex(c=>ids.every(k=>c[k]===1));
    if (j<0 || ids.length!==3) return null;
    triples.push({ch:'rgb'[j],ids});
  }
  if (triples.length!==4) return null;
  const chain = start(input,st,scope,lib,{fallback:true},null);
  const m = chain.pin.replace('--pin_','--met_'), tmp = chain.pin.replace('--pin_','--sum_');
  const pair = (a,b)=>'color-mix(in srgb-linear,'+a+','+b+')';
  const map = (src,rows)=>'color(from '+src+' srgb-linear '+rows.join(' ')+'/1)';
  const apply = (src,cols,scale)=>map(src,transpose(cols).map(r=>expr(r.map(v=>v*scale))));
  const pin = 'var('+chain.pin+')';
  const base = apply(pin,SPECTRAL_31_BASIS.map(c=>integrate(c.map((v,i)=>shifted[i]?0:v))),2);
  const [a,b,c,d] = triples.map(({ch,ids})=>{
    const delta = map('var('+m+')',ids.map(i=>expr(SPECTRAL_31_METAMERS.map(c=>c[i]))));
    const avg = pair(map(pin,[ch,ch,ch]),delta);
    const clipped = map(avg,['r','g','b'].map(v=>'clamp(0,2*'+v+',1)'));
    return apply(clipped,ids.map(i=>integrate(shifted.map((_,k)=>+(i===k)))),8);
  });
  const sum = proven==='affine' && active.length===1 ? singleMode(chain.pin,'var('+m+')',active[0],integrate) :
    pair(base,pair(pair(a,b),pair(c,d)));
  const extra = [[m,controls],[tmp,sum]], reg = registered(tmp,false);
  st.add.push(...extra);
  st.props.push(reg);
  chain.add.push(...extra);
  chain.props.push(reg);
  chain.source = map('var('+tmp+')',['r','g','b']);
  // The proof applies to this response only. Its interior might include
  // black, so never feed it as a strict interval to the next transform.
  if (proven) chain.proven = true;
  else st.chains.delete(chain.rep);
  return render(chain);
}

export function extendChain(name, got, {state:st, scope, inner}, lib) {
  const inputs = new Map(got.set);
  const input = got.fit?.input ?? inputs.get('--gamut-in') ?? inputs.get('--gamut-bg');
  let chain = st.chains?.get(input);
  if (chain?.proven) return mapper(chain,name,got,st,lib);
  if (!chain && st.chains && /^color-mix\(/i.test(input)) {
    const rep = blendConsumer(input,name,got,st,scope,lib,inputs);
    if (rep) return rep;
  }
  if (name === '--gamut-spectral-31') {
    const lamp = got.meta.illuminant;
    if (lamp === 'kelvin') return null;
    if (got.set.slice(1).some(([,s])=>num(s)!==0))
      return chain ? null : metamer(input,inputs,lamp,st,scope,lib);
    if (!chain && !inner) return null;
    // Bad severity tokens invalidate the relative color, whereas the
    // next spectral stage must produce opaque black. Keep the registered
    // output as a real substitution boundary before forcing alpha.
    if (chain?.liveSeverity || chain?.mayInvalidate) {
      const points = vertices(chain,lib);
      chain = start(input,st,scope,lib,{fallback:true,fixedBox:true,points:()=>points},null);
    }
    const domain = chain ? null : lib.domain(input);
    if (chain ? !prove(chain, x=>lib.mv(chain.matrix,x).every(inside)) : !domain) {
      // A rectangular color() has no polar hue. For open var() keep
      // the original Q3 guard. Routing signed RGB through OKLab would
      // clip negative lightness in WebKit before the band clamps.
      if (!chain && /^var\(\s*--[\w-]+\s*\)$/.test(input)) {
        const banks = clippedResponse(lamp);
        // A preceding spectrum is already a typed linear RGB color.
        // Read that output directly, retaining all twelve band clamps.
        if (banks && st.spectra?.has(input)) {
          const pin = input.slice(4, -1), out = '--gamut-out_' + scope + ++st.sid;
          st.props.push(registered(out, true));
          st.add.push([out, linearValue({pin,banks,mm:lib.mm,matrix:I,opaque:true})]);
          return 'var(' + out + ')';
        }
        if (banks) got.clipped = pin => linearValue({pin,banks,mm:lib.mm,matrix:I,opaque:true});
        return null;
      }
      if (!chain && !/^color\(\s*(?:srgb(?:-linear)?|display-p3|rec2020|a98-rgb|prophoto-rgb|xyz(?:-d(?:50|65))?)\s/i.test(input)) return null;
      const banks = clippedResponse(lamp);
      if (!banks) return null;
      return render(start(input,st,scope,lib,{fallback:!!chain},banks));
    }
    chain ??= start(input,st,scope,lib,domain,null);
    chain.opaque = true;
    chain.matrix = lib.mm(light(lamp),chain.matrix);
    return render(chain);
  }
  if (name === '--gamut-contrast-score' && got.out === '--gamut-wcag') {
    const fg = inputs.get('--gamut-fg');
    const fixed = chain ? fg : input;
    chain ??= st.chains?.get(fg);
    if (chain?.source || !chain?.opaque || !opaque(fixed) || !fits(chain,lib.profiles,lib)) return null;
    // Score reads its inputs on the parent. Supply the original expression
    // there, never a reference to a register defined only on the child.
    const row = lib.mm(lib.xyz,chain.matrix)[1];
    const y = round(lib.parse(fixed).xyz65[1]);
    got.set = [['--gamut-in',chain.input],['--gamut--y-row',expr(row)],['--gamut--y-fixed',y]];
    got.project = chain.domain.hue ? 'oklch(from var(--gamut-in,#808080) l c calc(h))' : 'var(--gamut-in,#808080)';
    discard(st,chain);
    return null;
  }
  const adapt = name === '--gamut-adapt' && got.meta.from && got.meta.to;
  const observer = name === '--gamut-cvd-sim' && got.meta.cvd;
  const first = !chain;
  if (first) {
    if (!inner || !(adapt || observer || got.fit?.method === 'css')) return null;
    const domain = lib.domain(input);
    if (!domain?.fallback) return null;
    chain = start(input,st,scope,lib,domain,null);
    // Adaptation, CVD and the CSS mapper preserve the alpha channel,
    // including transparent black for an invalid first substitution.
    chain.opaque = false;
  }
  const rep = step(chain,name,got,inputs,st,lib,adapt,observer);
  if (first && !rep) discard(st,chain);
  return rep;
}

function step(chain,name,got,inputs,st,lib,adapt,observer) {
  if (adapt) {
    const m = transpose(I.map(col => evalAdaptJs(col,got.meta.from,got.meta.to)));
    const next = lib.mm(lib.rgb,lib.mm(m,lib.mm(lib.xyz,chain.matrix)));
    if (!next.flat().every(v => Math.abs(v)<32)) return null;
    chain.matrix = next;
    return render(chain,'xyz-d65');
  }
  if (observer) {
    const s = num(inputs.get('--gamut-severity') ?? '1');
    if (!(s>=0 && s<=1)) {
      const live = severity(chain,inputs.get('--gamut-severity'),got.meta.cvd,lib);
      if (!live) return null;
      if (live.weight) {
        const pair = [live.weight,inputs.get('--gamut-severity')];
        st.add.push(pair);
        chain.add.push(pair);
      }
      chain.opaque = false;
      chain.liveSeverity = true;
      return rebase(chain,live.value,live.points);
    }
    const m = MACHADO_MATRICES[got.meta.cvd].map((r,i)=>r.map((v,j)=>I[i][j]+s*(v-I[i][j])));
    const next = lib.mm(m,chain.matrix);
    // An entire negative half-space becomes the constant zero row.
    // A crossing still needs a clamp and terminates composition.
    for (const row of next) {
      if (prove(chain,x=>inside(dot(row,x)))) continue;
      if (!prove(chain,x=>dot(row,x)<-.001)) return null;
      row.fill(0);
    }
    chain.matrix = next;
    return render(chain);
  }
  if (chain.opaque && !chain.banks && (name === '--gamut-contrast-color' || name === 'contrast-color' || name === '--gamut-readable-text')) {
    const choice = name === '--gamut-readable-text' ? readable(chain,inputs,lib) : winner(chain,inputs,lib);
    if (choice) {
      discard(st,chain);
      st.dFolded++;
    }
    return choice;
  }
  return mapper(chain,name,got,st,lib);
}
