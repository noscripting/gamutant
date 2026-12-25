// Partial evaluation of canonical part declarations only. Keep the same
// arithmetic and registration boundaries in both class and call syntax.
import { varsOf } from './amplify.mjs';

const P = '--gamut--', G = '--gamut-', out = G+'out';
const color = (src, body) => 'color(from '+src+' srgb-linear '+body+'/1)';
const mix = (a,b) => 'color-mix(in srgb-linear,'+a+','+b+')';
const value = k => 'var('+P+k+')';
const contrast = ['apca-text','wcag-cvd','brand-repair','theme-solve','palette-solve'];
const viewing = ['zcam','cam16-vc','hct-vc'];
const presses = ['fogra39','uncoated','newsprint'];
const lights = {d65:['.95046','1.0891'], d50:['.9643','.8251'], a:['1.0985','.3558']};
const surrounds = {average:1, dim:.9, dark:.8};
const keys = o => Object.keys(o);
const only = (o, names) => keys(o).every(k => names.includes(k));
const number = v => typeof v === 'string' && /^[+-]?(?:\d+|\d*\.\d+)(?:e[+-]?\d+)?$/i.test(v) ? +v : NaN;
const within = (x,lo,hi) => Number.isFinite(x) && x >= lo && x <= hi;
const light = x => typeof x === 'string' && Object.hasOwn(lights,x);
const surround = x => typeof x === 'string' && Object.hasOwn(surrounds,x) ? surrounds[x] : x;
const validView = (part,o) => only(o,['surround','la','white','mode','yb','whiteNits',
    ...(part==='cam16-vc' ? ['toWhite','toSurround','toLa'] : [])]) &&
  within(surround(o.surround),.5,1.2) && light(o.white) && within(o.la,1e-6,1e6) &&
  ['yb','whiteNits','toLa'].every(k => !(k in o) || within(o[k],1e-6,1e6)) &&
  (!('toWhite' in o) || light(o.toWhite)) && (!('toSurround' in o) || within(surround(o.toSurround),.5,1.2)) &&
  (!('mode' in o) || o.mode==='relative' || part==='zcam' && ['hunt','absolute'].includes(o.mode));
const validPress = o => only(o,['press','gcr','tac','bpc','paperSim']) && presses.includes(o.press) &&
  within(o.gcr,0,1) && within(o.tac,.5,4) && within(o.bpc,0,1) && within(o.paperSim,0,1);

function bind(text, table) {
  let result = '', last = 0;
  for (const {at,end,name,fallback} of varsOf(text)) {
    const fixed = table.get(name);
    result += text.slice(last,at) + (fixed != null ? fixed : fallback?.includes('var(')
      ? 'var('+name+','+bind(fallback,table)+')' : text.slice(at,end));
    last = end;
  }
  return result + text.slice(last);
}

// The precomputed zero-severity metric and the palette audit use
// different representations. The latter still needs its rounding grid.
function noMachado(v, sevProp) {
  if (v === 'clamp(0,var(--gamut-severity,1),1)' || v === 'clamp(0,var(--gamut-severity),1)') return '0';
  if (/^var\(--gamut--[\w-]+,srgb-linear clamp\(/.test(v)) return 'srgb-linear clamp(0,r,1) clamp(0,g,1) clamp(0,b,1)';
  if (!v.includes('var(--gamut-severity') && !(sevProp && v.includes('var(' + sevProp))) return v;
  if (v.startsWith('srgb-linear ')) return v.startsWith('srgb-linear clamp')
    ? 'srgb-linear clamp(0,r,1) clamp(0,g,1) clamp(0,b,1)' : 'srgb-linear r g b';
  return v.replaceAll('(1 - clamp(0,var(--gamut-severity),1))*','')
    .replaceAll('clamp(0,var(--gamut-severity,1),1)','0');
}

function stripIdentityMachado(v, idMachado) {
  if (!idMachado.size) return v;
  return v.replace(/color\(from (var\(--gamut--[\w-]+\)) var\((--gamut--[\w-]+),0\)\)/g,
    (m, src, p) => idMachado.has(p) ? src : m);
}

function findMachadoMeta(decls) {
  const sevProp = decls.find(([,v]) => v === 'clamp(0,var(--gamut-severity,1),1)')?.[0];
  const idMachado = new Set();
  for (const [p, v] of decls) {
    if (noMachado(v, sevProp) === 'srgb-linear r g b' && v !== 'srgb-linear r g b') idMachado.add(p);
  }
  return { sevProp, idMachado };
}

function collapseBrandObs(v, wide, idMachado) {
  const s = stripIdentityMachado(v, idMachado);
  const obs0 = s.match(/oklab\(from (oklab\(from color-mix\(var\(--gamut--[\w-]+\),oklab\(from var\(--gamut--[\w-]+\) calc\((?:1 - l|l\*-1 \+ 1)\) calc\(a\*-1\) calc\(b\*-1\)\/none\)\) var\(--gamut--[\w-]+,0\)\/1\)) (calc\(\(l - a\)\*max\(0,sign\(l - abs\(a\)\)\)\)) none 0\)/);
  if (!obs0) return s;
  const fullRe = /oklab\(from color-mix\(oklab\(from color-mix\(oklab\(from oklab\(from color-mix\(.+?0 0 0\/max\(l,a\)\)/;
  if (!wide) return s.replace(fullRe, 'oklab(from ' + obs0[1] + ' 0 0 0/' + obs0[2] + ')');
  const obs1 = s.match(/oklab\(from (oklab\(from color-mix\(color\(from color\(from var\(--gamut--[\w-]+\) var\(--gamut--[\w-]+\)\) var\(--gamut--[\w-]+\)\),oklab\(from color\(from color\(from var\(--gamut--[\w-]+\) var\(--gamut--[\w-]+\)\) var\(--gamut--[\w-]+\)\) calc\((?:1 - l|l\*-1 \+ 1)\) calc\(a\*-1\) calc\(b\*-1\)\/none\)\) var\(--gamut--[\w-]+,0\)\/1\)) none (calc\(\(l - a\)\*max\(0,sign\(l - abs\(a\)\)\)\)) 0\)/);
  if (!obs1) return s;
  return s.replace(fullRe, 'oklab(from color-mix(oklab(from ' + obs0[1] + ' ' + obs0[2] + ' none 0),oklab(from ' + obs1[1] + ' none ' + obs1[2] + ' 0)) 0 0 0/max(l,a))');
}

function normal(part, decls) {
  const { sevProp, idMachado } = findMachadoMeta(decls);
  const m = new Map(decls.map(([p,v])=>[p,noMachado(v, sevProp)]));
  if (part==='apca-text' || part==='wcag-cvd') {
    const rawT5 = m.get(P+'t5');
    const mt5 = /^var\((--gamut--k\w+)(?:,0)?\)$/.exec(rawT5 ?? '');
    if (mt5 && m.has(mt5[1])) m.set(P+'t5', m.get(mt5[1]));
  }
  if (part==='palette-solve') {
    // At severity 0, the severity-aware gap formula has no var(--gamut-severity) left and never goes IACVT,
    // so its severity=1 fallback inside var(--sev, var(--fallback, 0)) is dead.
    const sevEntry = decls.find(([,v]) => v.includes('clamp(0,var(--gamut-severity),1)'));
    if (sevEntry) {
      const sevKey = sevEntry[0];
      const re = new RegExp(`var\\(${sevKey.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')},\\s*var\\(--gamut--[\\w-]+,0\\)\\)`, 'g');
      for (const [p, v] of m) if (v.includes(sevKey)) m.set(p, v.replace(re, `var(${sevKey})`));
    }
    return [...m];
  }
  const lumProp = [...m].find(([,v])=>/^calc\((?:var\(--gamut--[\w-]+\)\*r \+ var\(--gamut--[\w-]+\)\*g \+ var\(--gamut--[\w-]+\)\*b|r\*\.2126 \+ \.7152\*g \+ \.0722\*b)\)$/.test(v))?.[0] ?? P+'k23';
  const apcaLumProp = [...m].find(([,v])=>/^calc\((?:\((?:var\(--gamut--[\w-]+\)\*r \+ var\(--gamut--[\w-]+\)\*g \+ var\(--gamut--[\w-]+\)\*b|r\*\.2126 \+ \.7152\*g \+ \.0722\*b)\)\*6\.30957e-8|r\*1\.34141e-8 \+ 4\.5126e-8\*g \+ 4\.55551e-9\*b)\)$/.test(v))?.[0];
  const apcaLum = apcaLumProp ? 'var('+apcaLumProp+',0)' : 'calc(var('+lumProp+',0)*6.30957e-8)';
  const toeProp = [...m].find(([,v])=>/^srgb (?:max|clamp)\(0,(?:r\*1055|1055\*r) - \.055/.test(v))?.[0] ?? P+'k33';
  const slopeProp = [...m].find(([,v])=>/^clamp\(0,max\(b\/max\(1e-6,(?:2\*)?r\),/.test(v))?.[0] ?? P+'k20';
  const pairProp = [...m].find(([,v])=>v.startsWith('srgb-linear var(') && v.endsWith(' none'))?.[0] ?? P+'k22';
  const k34Prop = [...m].find(([,v])=>v==='color(from var(--gamut--t4) srgb-linear none none none/calc(r*.5 + .5))')?.[0];
  if (part==='brand-repair') {
    const raw = color('color(from var(--gamut--v0) var('+toeProp+',0)/1)', apcaLum+' 0 0');
    const lane = 'max(.00448,r,.00448 + .741*r,.00348 + .83*r)';
    m.set(P+'v1', color(raw, lane+' '+lane+' 0'));
    if (m.has(P+'rb-o')) m.set(P+'rb-o', collapseBrandObs(m.get(P+'rb-o'), false, idMachado));
    return [...m];
  }
  const ap = part!=='wcag-cvd';
  const put = (i,v) => m.set(P+'t'+i,v);
  // Preserve the original luminance computation, including its APCA toe.
  function y(i,srcProp) {
    const initial = ap ? 'color(from var('+srcProp+') var('+toeProp+',0))' : 'var('+srcProp+')';
    const raw = color(initial, (ap?apcaLum:'var('+lumProp+',0)')+' 0 0');
    const lane = ap ? 'max(.00448,r,.00448 + .741*r,.00348 + .83*r)' : 'r';
    put(i,color(raw,[lane,lane,lane].join(' ')));
    put(i+1,value('t'+i));
  }
  const bgSrc = [...m].find(([,v])=>/^color\(from var\(--gamut-bg,/.test(v))?.[0] ?? P+(ap?'k67':'t7');
  const fgRaw = [...m].find(([,v])=>/^color\(from var\(--gamut-fg,/.test(v))?.[0] ?? P+'k26';
  const fgSrc = m.get(P+'t1') === 'var('+fgRaw+')' ? P+'t1' : fgRaw;
  y(ap?7:8,bgSrc);
  if (part==='theme-solve') y(9,fgSrc);
  else {
    const q = 'color(from var(--gamut--t0) var('+pairProp+',0)/1)';
    const slope = color(mix(q,color(value('t5'),'none none r')),'var('+slopeProp+',0) none none');
    let inv;
    if (ap) inv = color(value('t4'),'none none g');
    else {
      const inv2 = m.get(P+'t5').replace(k34Prop?'var('+k34Prop+',0)':'r*.5 + .5',
        k34Prop?'color(from var(--gamut--t4) srgb-linear none none none/calc(1 - .5*r))':'1 - r*.5');
      m.set(P+'kiv', inv2);
      inv = color(value('kiv'),'none none r');
    }
    const kept = color(mix(color(q,'none r none'),inv),
      'none '+(ap?'max(0,sign(g - b))':'min(1,sign(g + b - 1) + 1)')+' none');
    put(6,color(mix(slope,kept),'max(r,g) 0 0'));
  }
  if (part!=='theme-solve') { m.delete(P+'t1'); m.delete(P+'t2'); m.delete(P+'t3'); }
  return [...m];
}

function press(decls,o,patch) {
  const m = new Map(decls);
  const constants = new Map(decls.filter(([p,v])=>p.startsWith(P+'e') && /^-?(?:\d+|\d*\.\d+)$/.test(v) && v!=='.001'));
  const unitGainProp = [...constants].find(([,v])=>v==='1')?.[0] ?? P+'e0';
  const effKRe = /color\(from var\(--gamut--v\d+\) srgb-linear none none none\/calc\(r\*\.5 \+ \.5\)\)/;
  const effKProp = [...m].find(([p,v])=>p.startsWith(P+'e') && effKRe.test(v))?.[0];
  const effKInline = !effKProp ? [...m.values()].map((v)=>effKRe.exec(v)?.[0]).find(Boolean) : null;
  const paperProp = [...m].find(([p,v])=>p.startsWith(P+'e') && v.startsWith('srgb-linear calc(r*(1 + var(--gamut-paper-sim,'))?.[0];
  const bpcProp = [...m].find(([p, v]) => p.startsWith(P + 'v') && v.includes('--gamut-bpc'))?.[0] ?? P + 'v10';
  if (o.input) constants.set(G+'in', o.input);
  if (patch) {
    // The existing difference and alarm rows read effective K. Restore
    // dot gain from the first lane of the fitted black ink value.
    if ((!effKProp && !effKInline) || !m.has(G+'cmyk-k'))
      throw Error('Missing effective black ink in soft-proof');
    // With black point compensation off the reference is the same
    // opaque input in Lab. Its clients convert it to Lab or LCH already.
    if (!o.bpc) constants.set(bpcProp, o.input);
    const effKRepl = 'color(from var(--gamut-cmyk-k) srgb-linear none none none/calc(.5 + .5*r*(1 + '+patch.tvi+'*(1 - r))))';
    m.set(G+'cmyk-cmy',patch.cmy);
    m.set(G+'cmyk-k',patch.black);
    m.set(out,patch.proof);
    if (effKProp) m.set(effKProp, effKRepl);
    else for (const [p,v] of m) if (v.includes(effKInline)) m.set(p, v.replaceAll(effKInline, effKRepl));
  }
  for (const k of ['tac','gcr','bpc','paperSim']) constants.set(G+(k==='paperSim'?'paper-sim':k),String(o[k]));
  return [...m].map(([p,v])=>{
    if (!o.paperSim && p===paperProp) v='srgb-linear r g b';
    if (!o.bpc && p===bpcProp) v=v.replace(/srgb-linear calc\(r \+ var\(--gamut-bpc.*?\)\/1\)/,'srgb-linear r g b/1)');
    if (o.press==='fogra39') v=v.replaceAll('var('+unitGainProp+')*','').replaceAll('/var('+unitGainProp+')','');
    v=bind(v,constants).replaceAll('clamp(.5,'+o.tac+',4)',String(o.tac));
    return [p,v];
  });
}

function specializePressIf(ifDecls, decls, o) {
  const constants = new Map(decls.filter(([p,v])=>p.startsWith(P+'e') && /^-?(?:\d+|\d*\.\d+)$/.test(v) && v!=='.001'));
  for (const k of ['tac','gcr','bpc','paperSim']) constants.set(G+(k==='paperSim'?'paper-sim':k),String(o[k]));
  const isFogra = o.press === 'fogra39';
  const hasBoolFlags = ifDecls.some(([p]) => p === P + 'es-1d');
  const zkEntry = ifDecls.find(([, v]) => v.includes('sign(min(r,g,b))'));
  const zkProp = zkEntry?.[0] ?? null;
  const zkCond = hasBoolFlags ? `style(${P}es-zk)` : (zkProp ? `(not style(${zkProp}:color(srgb-linear 1 1 0)))` : null);
  const is1DCond = hasBoolFlags ? `style(${P}es-1d)` : (zkProp ? `style(${zkProp}:color(srgb-linear 0 0 1))` : null);
  const skipKCond = hasBoolFlags ? `style(${P}es-sk)` : (zkProp ? `((not style(${zkProp}:color(srgb-linear 1 1 0))) and (not style(${zkProp}:color(srgb-linear 0 1 0))))` : null);
  const is1DPrefix = is1DCond ? `${is1DCond}:` : null;
  const tacDefault = '((not style(--gamut-tac)) or style(--gamut-tac:3))';
  const unwrapIfBranch = (val, prefix) => {
    if (!val.startsWith(prefix)) return null;
    let depth = 1;
    for (let i = prefix.length; i < val.length; i++) {
      if (val[i] === '(') depth++;
      else if (val[i] === ')') depth--;
      else if (depth === 1 && val.startsWith(';else:', i)) return val.slice(prefix.length, i);
    }
    return null;
  };
  const stripFirstBranch = (val, prefix) => {
    if (!prefix || !val.startsWith('if(' + prefix)) return val;
    let depth = 1;
    for (let i = 3 + prefix.length; i < val.length; i++) {
      if (val[i] === '(') depth++;
      else if (val[i] === ')') depth--;
      else if (depth === 1 && val[i] === ';') return 'if(' + val.slice(i + 1);
    }
    return val;
  };
  const outDecls = [];
  for (let [p, v] of ifDecls) {
    if (v.includes('--gamut-bpc')) continue;
    if (!isFogra) {
      // On uncoated/newsprint, restoreRules override yn0/g2/cmyk-cmy/out and pin zkReg to (r, 1, 0),
      // so only the press-independent zero-K shortcuts (zkReg, zk flag, xB, k0, cmy0) remain active.
      if (p === zkProp) {
        const m = v.match(/color\(from var\((--gamut--v\d+)\) srgb-linear max\(0,sign\(min\(r,g,b\)\)\)/);
        if (!m) continue;
        v = `color(from var(${m[1]}) srgb-linear max(0,sign(min(r,g,b))) 1 0/1)`;
      } else if (hasBoolFlags && p === P + 'es-zk') {
        v = `if(not style(${zkProp}:color(srgb-linear 1 1 0)):1;else:initial)`;
      } else if (hasBoolFlags && (p === P + 'es-1l' || p === P + 'es-1d' || p === P + 'es-sk')) {
        continue;
      } else if (zkCond && v.includes(zkCond) && !v.includes('color(srgb-linear 0 1 0)') && !v.includes('--gamut--es-yn0') && p !== P + 'es-sk') {
        v = stripFirstBranch(v, is1DPrefix);
      } else {
        continue;
      }
      v = bind(v, constants).replaceAll('clamp(.5,' + o.tac + ',4)', String(o.tac));
      outDecls.push([p, v]);
      continue;
    }
    if (p === P + 'es-1l' || (hasBoolFlags && v.startsWith(`if(style(${P}es-1l):`) && p !== zkProp)) {
      continue;
    } else if (p === P + 'es-1d') {
      v = v.replace(`style(${P}es-1l) or `, '');
    } else if (p === zkProp) {
      const m1l = v.match(/^if\(style\(--gamut--es-1l\):[^;]+;(?:\(not style\(--gamut--e[\da-f]+\)\)|not style\(--gamut--e[\da-f]+\)|\(\(not style\(--gamut-press\)\) or style\(--gamut-press:fogra39\)\)):([\s\S]+)$/);
      if (m1l) {
        const inner = unwrapIfBranch('if(' + m1l[1], 'if(');
        if (inner) v = inner;
      } else {
        const mPress = v.match(/^if\((?:not style\(--gamut--e[\da-f]+\)|\(not style\(--gamut-press\)\) or style\(--gamut-press:fogra39\)):/);
        const inner = mPress ? unwrapIfBranch(v, mPress[0]) : null;
        if (inner) v = inner;
      }
    } else if (p === G + 'cmyk-k') {
      continue;
    } else if (v.includes('round(clamp(.54,')) {
      continue;
    } else if ((v.includes('color(srgb-linear 0 1 0)') || (skipKCond && v.startsWith(`if(${skipKCond}:`))) && v.includes(':lab(50 0 0);else:')) {
      continue;
    }
    if (p === out && v.startsWith('if((not style(--gamut-paper-sim))')) {
      if (o.paperSim) continue;
      const inner = unwrapIfBranch(v, 'if((not style(--gamut-paper-sim)) or style(--gamut-paper-sim:0):');
      if (!inner) continue;
      v = inner;
    }
    if (v.includes(tacDefault)) {
      const escTac = tacDefault.replace(/[()]/g, '\\$&');
      const esc1D = is1DCond.replace(/[()]/g, '\\$&');
      if (o.tac === 3) {
        if (p === G + 'cmyk-cmy') {
          const m1 = v.match(new RegExp(`^if\\(${escTac} and (${esc1D}:[^;]+);else:`));
          if (m1) v = `if(${m1[1]};else:${decls.find(([dp]) => dp === p)?.[1] ?? ''})`;
        } else {
          v = v.replaceAll(` and ${tacDefault}`, '').replaceAll(`${tacDefault} and `, '');
        }
      } else {
        if (p === out) {
          v = stripFirstBranch(v, `${is1DCond} and ${tacDefault}:`);
        } else if (p === G + 'cmyk-cmy') {
          const inner = v.match(new RegExp(`^if\\(${escTac} and ${esc1D}:[^;]+;else:([\\s\\S]+)\\)$`))?.[1];
          if (inner) {
            const tacMarker = `if(${tacDefault} and ${skipKCond}:.75;else:`;
            const idx = inner.indexOf(tacMarker);
            if (idx >= 0) {
              let depth = 1, end = -1;
              for (let i = idx + tacMarker.length; i < inner.length; i++) {
                if (inner[i] === '(') depth++;
                else if (inner[i] === ')') { depth--; if (depth === 0) { end = i; break; } }
              }
              v = end > 0 ? inner.slice(0, idx) + inner.slice(idx + tacMarker.length, end) + inner.slice(end + 1) : inner;
            } else {
              v = inner;
            }
          }
        } else {
          v = v.replaceAll(tacDefault, 'style(--gamut--never:1)');
        }
      }
    }
    v = bind(v, constants).replaceAll('clamp(.5,' + o.tac + ',4)', String(o.tac));
    outDecls.push([p, v]);
  }
  return outDecls;
}

// Evaluate the small, closed numeric subgraph of the viewing conditions.
// Never execute an authored string. Unknown functions, units, colors,
// unbound inputs and arithmetic outside the subset stay in the stylesheet.
function scalar(s) {
  if (s.includes('var(') || !/^[\s\da-z.,+*/()-]+$/.test(s)) return;
  const functions = {calc:x=>x,clamp:(l,x,h)=>Math.max(l,Math.min(x,h)),
    pow:Math.pow,exp:Math.exp,log:Math.log,max:Math.max,min:Math.min,sqrt:Math.sqrt};
  const t = s.match(/(?:\d*\.)?\d+(?:e[+-]?\d+)?|[a-z]+|\S/g) ?? [];
  let i = 0;
  const take = x => t[i]===x && ++i;
  function term() {
    if (take('-')) return -term();
    if (take('(')) { const a=sum(); return take(')') ? a : NaN; }
    const k=t[i++];
    if (!Object.hasOwn(functions,k)) return number(k);
    if (!take('(')) return NaN;
    const args=[sum()];
    while (take(',')) args.push(sum());
    return take(')') ? functions[k](...args) : NaN;
  }
  function product() {
    let x=term();
    while (i<t.length) { if (take('*')) x*=term(); else if (take('/')) x/=term(); else break; }
    return x;
  }
  function sum() {
    let x=product();
    while (i<t.length) { if (take('+')) x+=product(); else if (take('-')) x-=product(); else break; }
    return x;
  }
  const x=sum();
  if (i===t.length && Number.isFinite(x)) return String(x);
}

function view(part,decls,o) {
  const z=part==='zcam', cam=part==='cam16-vc';
  const nits=o.whiteNits ?? (z?203:100);
  const yb=o.yb ?? (z?nits*.2:cam?20:18.419);
  const [x,b]=lights[o.white], [tx,tb]=lights[o.toWhite ?? o.white];
  const table=new Map(Object.entries({
    'white-x':x,'white-z':b,'hdr-white-nits':nits,'hdr-la':o.la,'hdr-background':yb,
    surround:surround(o.surround),'to-surround':surround(o.toSurround ?? o.surround),
    'to-white-x':tx,'to-white-z':tb,'to-la':o.toLa ?? o.la,'to-background':yb,'to-white-nits':nits,
  }).map(([p,v])=>[G+p,String(v)]));
  const m=new Map(decls);
  for (const k of table.keys()) m.delete(k);
  if (z) {
    for (const [p, v] of m) {
      if (v.includes('0*var(--gamut--sp) + ')) m.set(p, v.replaceAll('0*var(--gamut--sp) + ', ''));
    }
  }
  let changed=true;
  while (changed) {
    changed=false;
    for (const [p,v] of m) {
      if ((!p.startsWith(P+'s') && !p.startsWith(P+'vm') && !p.startsWith(P+'vn') && !p.startsWith(P+'zn') && !(part==='hct-vc' && p.startsWith(P+'v'))) || table.has(p) || (z && v.includes('42891/320'))) continue;
      const n=scalar(bind(v,table));
      if (n!==undefined) { table.set(p,n); changed=true; }
    }
    if (!changed && z) {
      const seen = new Map();
      for (const [p,v] of [...m]) {
        if (!p.startsWith(P) || table.has(p)) continue;
        const b = bind(v,table);
        const prev = seen.get(b);
        if (prev) { table.set(p,'var('+prev+')'); m.delete(p); changed=true; }
        else seen.set(b,p);
      }
    }
  }
  return [...m].map(([p,v])=>{
    let next = bind(v,table)
      .replace(/calc\(0\*(?:\d*\.)?\d+ \+ /g,'calc(')
      .replace(/var\((--gamut--[\w-]+),color\(from var\(--gamut--[\w-]+\) xyz [^;{}]+(?:\/1)?\)\)/g,(all,k)=>m.has(k)?'var('+k+')':all)
      .replace(/clamp\(\.5,([\d.]+),1\.2\)/g,'$1');
    if (z) {
      next = next
        .replace(/\(1 - [\d.e+-]+ \+ [\d.e+-]+\*[\d.]+\/max\(1e-9,[^)]+\)\)/g, (expr) => scalar(expr) ?? expr)
        .replace(/color-mix\(in xyz,color\(xyz calc\(0\*[\d.]+\) 0 0\) 0%,(var\(--gamut--[\w-]+\)) 100%\)/g, '$1');
      const cmPref = /^color-mix\(in xyz,color\(xyz calc\(0\*[\d.]+\) 0 0\) 0%,/;
      if (cmPref.test(next) && next.endsWith(' 100%)')) next = next.replace(cmPref, '').slice(0, -6);
    }
    if (z && p === out && next.startsWith('var(--gamut--') && next.endsWith(')')) {
      const comma = next.indexOf(',');
      const key = comma > 0 ? next.slice(4, comma).trim() : '';
      if (key && m.has(key) && m.get(key) !== 'initial') next = `var(${key})`;
    }
    return [p, next];
  });
}


// The wide conversion and its rounded inverse are not an identity,
// even at severity zero. Keep one transformed observer beside the
// normal one on a wide target. The other two read its stored result.
function wideRows(part,decls,rows) {
  if (!['apca-text','wcag-cvd','theme-solve'].includes(part)) return [];
  const { sevProp, idMachado } = findMachadoMeta(decls);
  const m=new Map(rows), wide=[];
  for (const [p,v] of decls) {
    if ((v===m.get(p) && p!==P+'t1') || !p.startsWith(P+'t') || p===P+'t2' || p===P+'t3') continue;
    let next=noMachado(v, sevProp).replaceAll(value('t2'),value('t1')).replaceAll(value('t3'),value('t1'));
    for (const id of idMachado) next=next.replaceAll('var('+id+',0)','srgb-linear r g b');
    wide.push([p,next.replace(/var\(--gamut--k(?:29|30|31),0\)/g,'srgb-linear r g b')]);
  }
  return wide;
}

const isFastIfParams = (p) => /^\(color:\s*if\(style\(--a:\s*b\):\s*red\)\)/.test((p ?? '').trim());
const isNotFastIfParams = (p) => /^not\s*\(color:\s*if\(style\(--a:\s*b\):\s*red\)\)$/.test((p ?? '').trim());
const isNaryMixParams = (p) => /\(color:\s*color-mix\(in\s+[\w-]+,\s*red[^,]*,\s*red[^,]*,\s*red/.test((p ?? '').trim());

export function controlCall(part,got,decls,rules,reachable) {
  const input=new Map(got.set);
  const num=(k,d)=>input.has(G+k)?number(input.get(G+k)):d;
  let rows, profile;
  if (part==='zcam') {
    const notIf = rules.find((r) => r.chain.some(([n, p]) => n === 'supports' && isNotFastIfParams(p)));
    if (notIf) decls = [...decls, ...notIf.decls];
  }
  if (contrast.includes(part) && num('severity',1)===0) {
    profile={severity:0};
    rows=normal(part,decls);
  } else if (viewing.includes(part)) {
    if (input.size===1 && input.has(G+'in')) return;
    profile={white:got.meta.white,surround:num('surround',1),la:num('hdr-la',part==='zcam'?100:part==='cam16-vc'?31.831:11.726)};
    if (part==='cam16-vc') Object.assign(profile,{toWhite:got.meta.toWhite,
      toLa:num('to-la',profile.la), toSurround:num('to-surround',profile.surround)});
    if (validView(part,profile)) rows=view(part,decls,profile);
  } else if (part==='soft-proof' || part==='cmyk-from') {
    const id=got.meta.press;
    profile={press:id,gcr:num('gcr',.5),tac:num('tac',[3,2.6,2.2][presses.indexOf(id)]),
      bpc:num('bpc',0),paperSim:num('paper-sim',0)};
    if (validPress(profile)) rows=press(decls,profile);
  }
  if (!rows) return;
  let pressZkProp = null;
  const keepRules = rules.flatMap((r) => {
    const isPressIf = (part === 'soft-proof' || part === 'cmyk-from') && r.chain.some(([n, p]) => n === 'supports' && isFastIfParams(p) && !p.includes('-apple-system-body'));
    if (isPressIf) {
      const next = specializePressIf(r.decls, decls, profile);
      pressZkProp ??= next.find(([, v]) => v.includes('sign(min(r,g,b))'))?.[0] ?? null;
      return next.length ? [{ ...r, decls: next }] : [];
    }
    if (r.chain.some(([n, p]) =>
      n === 'supports' && (isFastIfParams(p) || (part === 'zcam' && isNotFastIfParams(p))
        || ((contrast.includes(part) || part === 'soft-proof' || part === 'cmyk-from') && isNaryMixParams(p))))) return [];
    return [r];
  });
  if (pressZkProp) {
    const rowsMap = new Map(rows);
    const g0BaseVal = rowsMap.get(pressZkProp);
    if (g0BaseVal && /^lab\(from var\(--gamut--v\d+\) calc\(100 - l\) calc\(a\*-1\) calc\(b\*-1\)\)$/.test(g0BaseVal)) {
      const refZk = `var(${pressZkProp})`;
      for (const [rp, rv] of rowsMap) {
        if (rp !== pressZkProp && rv.includes(refZk)) rowsMap.set(rp, rv.replaceAll(refZk, g0BaseVal));
      }
      rowsMap.delete(pressZkProp);
      rows = [...rowsMap];
    }
  }
  const wide=wideRows(part,decls,rows);
  const atRules=wide.length ? [...keepRules,{chain:[['container','style(--gamut-target:display-p3) or style(--gamut-target:rec2020)']],decls:wide}] : keepRules;
  return {key:JSON.stringify(profile),decls:reachable(rows,atRules.flatMap(r=>r.decls)),atRules};
}

// Bind a fixed destination gamut on fit-screen. When fastInside is true,
// preserve the built-in IF_SUPPORTS in-gamut shortcut with the fixed target;
// when fastInside is false, strip the shortcut guard and search unconditionally.
function fixedFit(m, { target, fastInside = true }, extra = []) {
  m.delete(P + 'tgt');
  m.delete(P + 'cs0');
  if (!fastInside) {
    const runProp = [...m].find(([, v]) => v === '')?.[0];
    if (runProp) m.delete(runProp);
    for (const [p, v] of m) {
      let next = runProp && v.startsWith('var(' + runProp + ') ') ? v.slice(('var(' + runProp + ') ').length) : v;
      if (p === out && /^var\(--gamut--[\w-]+,/.test(next) && next.endsWith(')')) {
        next = next.slice(next.indexOf(',') + 1, -1);
      }
      m.set(p, next);
    }
  }
  // The full bundle shares its missing-hue repair with screen-edge. Once
  // split out, the repair can use fit-screen's existing seed binding, and
  // the fixed-target sheet can factor the repeated clip/hsc/hst expressions.
  const seed = m.get(P + 'cs2');
  const clip = target + ' clamp(0,r,1) clamp(0,g,1) clamp(0,b,1)';
  const hsc = 'calc(l/alpha/64) calc(a/alpha/alpha) calc(b/alpha/alpha)';
  const hst = 'sign(.01998 - hypot(128*alpha*l - 1,(4*alpha - 2)*alpha*c))';
  const outRows = [...m].map(([p, v]) => {
    if (seed && p !== P + 'cs2') v = v.replaceAll(seed, value('cs2'));
    v = v.replaceAll(value('tgt'), target).replaceAll(value('cs0'), target);
    return [p, v];
  });
  for (const [slug, expr, minHits] of [['cs4', clip, 2], ['cs3', hsc, 2], ['cs5', hst, 2]]) {
    let hits = 0;
    for (const [, v] of outRows) hits += v.split(expr).length - 1;
    const refHits = extra.reduce((n, [, v]) => n + (v.split(value(slug)).length - 1), 0);
    if ((hits >= minHits || refHits >= 1) && !m.has(P + slug)) {
      for (const row of outRows) row[1] = row[1].replaceAll(expr, value(slug));
      outRows.unshift([P + slug, expr]);
    }
  }
  return outRows;
}

const fitTargets=['srgb','display-p3','rec2020','a98-rgb','prophoto-rgb'];
const fitMethods=['css','ray-trace','adaptive','edge-seeker'];
function valid(part,o) {
  if (!o || typeof o!=='object' || Array.isArray(o)) return false;
  if (contrast.includes(part)) return only(o,['severity']) && o.severity===0;
  if (viewing.includes(part)) return validView(part,o);
  if (part==='soft-proof') return validPress(o);
  if (part==='fit-screen') return only(o,['target','method','fastInside']) &&
    fitTargets.includes(o.target) && (!('method' in o) || fitMethods.includes(o.method)) &&
    (!('fastInside' in o) || typeof o.fastInside==='boolean');
  return only(o,['space','alpha','hdr','bytes']) && o.alpha===false && o.hdr===false &&
    ['srgb','srgb-linear','xyz-d65','oklab','oklch'].includes(o.space) &&
    (!('bytes' in o) || typeof o.bytes==='boolean');
}

const names = new Set([...contrast,...viewing,'soft-proof','fit-screen','color-extract']);
const entries = r => r.nodes.filter(d=>d.type==='decl').map(d=>[d.prop,d.value]);
const declarations = rows => rows.map(([p,v])=>p+':'+v).join(';');

// Split shared selectors before editing. Compare declaration lists
// rather than selectors, since a part sheet narrows shared selectors.
export function bindControls(sheet,part,o,postcss,read,reachable,fit,pressSurfaces) {
  if (!names.has(part)) return false;
  let patch;
  if (part==='soft-proof' && typeof o?.input==='string' && /^#[a-f0-9]{6}$/i.test(o.input) && pressSurfaces) {
    const {input,...controls}=o;
    if (!validPress({...controls,gcr:.5,tac:3})) throw Error('Invalid gamutant specialization for '+part);
    patch=pressSurfaces(o);
  } else if (!valid(part,o)) throw Error('Invalid gamutant specialization for '+part);
  const selector='.gamut-'+part;
  const canonical=postcss.parse(read(part));
  if (part==='color-extract') {
    extract(sheet,canonical,o,postcss);
    return true;
  }
  const pressPart=part==='soft-proof';
  const owns = s=>s===selector || pressPart && s==='.gamut-cmyk-from';
  const base=[], extra=[], overrides=[], remove=[];
  canonical.walkRules(r=>{
    if ((r.parent.name==='layer' || (part==='zcam' && r.parent.name==='supports' && isNotFastIfParams(r.parent.params))) && r.selectors.some(owns)) base.push(...entries(r));
    if (pressPart && r.selectors.includes(selector+'.gamut-press-'+o.press)) overrides.push(...entries(r));
    if (part==='zcam' && r.parent.params==='style(--gamut-zcam-mode:'+o.mode+')') overrides.push(...entries(r));
  });
  const { sevProp, idMachado } = contrast.includes(part) ? findMachadoMeta(base) : { sevProp: null, idMachado: new Set() };
  const baseMap = new Map(base);
  let layer, found=[], hasWideContainer = false;
  let unionRule = null, wcagIfRule = null, pressIfRule = null;
  const unionRules = [], p3Rules = [], recRules = [];
  const effKReSheet = /color\(from var\(--gamut--v\d+\) srgb-linear none none none\/calc\(r\*\.5 \+ \.5\)\)/g;
  const patchEffK = patch ? 'color(from var(--gamut-cmyk-k) srgb-linear none none none/calc(.5 + .5*r*(1 + '+patch.tvi+'*(1 - r))))' : null;
  sheet.walkRules(r=>{
    if (part==='palette-solve' && r.selector.startsWith(selector) && r.selector!==selector) {
      if (r.parent?.type==='atrule' && r.parent.name==='supports' && (isFastIfParams(r.parent.params) || isNaryMixParams(r.parent.params))) {
        remove.push(r);
        return;
      }
      r.walkDecls(d=>{d.value=noMachado(d.value, sevProp);});
      if (r.selector === selector + ':not(.gamut-palette-audit)') {
        const spM = /max\(1\.875,3\.75\*var\(--gamut--[\w-]+\)\)/.exec(r.toString());
        const spExpr = spM ? spM[0] : 'max(1.875,3.75*var(--gamut--k011))';
        const f0Expr = 'clamp(0,alpha/max(1e-6,125.4*alpha - 14850*(l + a + b)) - 1/99,1)';
        let spHits = 0, f0Hits = 0;
        r.walkDecls(d => {
          spHits += d.value.split(spExpr).length - 1;
          f0Hits += d.value.split(f0Expr).length - 1;
        });
        if (spHits >= 4) {
          r.walkDecls(d => { d.value = d.value.replaceAll(spExpr, 'var(--gamut--sp)'); });
          r.prepend({ prop: '--gamut--sp', value: spExpr });
        }
        if (f0Hits >= 3) {
          r.walkDecls(d => { d.value = d.value.replaceAll(f0Expr, 'var(--gamut--f0)'); });
          r.prepend({ prop: '--gamut--f0', value: f0Expr });
        }
      }
      extra.push(...entries(r));
    }
    if (pressPart && r.selectors.some(s=>s.startsWith(selector+'.gamut-press-'))) { remove.push(r); return; }
    // Alarm, plate and ECG rules also consume private aliases of the
    // press graph. A fixed swatch must keep their transitive inputs.
    if (pressPart && o.input && r.selectors.some(s=>s.startsWith(selector+'-') || s.startsWith('.gamut-cmyk-plate-'))) {
      if (patch && !r.selectors.some(owns)) {
        r.walkDecls(d=>{
          if (!o.bpc) d.value=d.value.replaceAll(value('v10'),o.input);
          d.value=d.value.replace(effKReSheet, patchEffK);
        });
      }
      if (patch && r.selectors.some(owns)) {
        extra.push(...entries(r).map(([p,v])=>[p, (!o.bpc ? v.replaceAll(value('v10'), o.input) : v).replace(effKReSheet, patchEffK)]));
      } else {
        extra.push(...entries(r));
      }
    }
    if (!r.selectors.some(owns)) return;
    if (r.parent.name==='layer' || (part==='zcam' && r.parent.name==='supports' && isNotFastIfParams(r.parent.params))) {
      found.push(...entries(r));
      if (r.parent.name==='layer') layer ??= r.parent;
    } else if (part==='fit-screen' && r.parent.name==='supports' && (r.parent.params.trim()==='(-moz-orient:inline)' || r.parent.params.includes('font:-apple-system-body'))) {
      const pStr = r.parent.params.trim();
      const fitSeed = baseMap.get(P + 'cs2');
      const fitClip = o.target + ' clamp(0,r,1) clamp(0,g,1) clamp(0,b,1)';
      const fitHsc = 'calc(l/alpha/64) calc(a/alpha/alpha) calc(b/alpha/alpha)';
      const fitHst = 'sign(.01998 - hypot(128*alpha*l - 1,(4*alpha - 2)*alpha*c))';
      const isFfRule = pStr.includes('-moz-orient:inline') && pStr.includes('not (color:if(');
      const isWkIfRule = pStr.includes('(color:if(style(--a:b):red))') && pStr.includes('font:-apple-system-body') && !pStr.includes('not (color:if(');
      if (o.fastInside === false && isFfRule) {
        r.walkDecls(d => {
          let v = d.value.replaceAll(value('tgt'), o.target).replaceAll(value('cs0'), o.target).replaceAll(fitClip, value('cs4')).replaceAll(fitHsc, value('cs3')).replaceAll(fitHst, value('cs5'));
          if (fitSeed) v = v.replaceAll(fitSeed, value('cs2'));
          overrides.push([d.prop, v]);
        });
        remove.push(r);
        return;
      }
      if (isWkIfRule && entries(r).some(([p]) => p === P + 'fm6')) {
        if (o.fastInside === false || (o.target !== 'rec2020' && o.target !== 'prophoto-rgb')) {
          remove.push(r);
          return;
        }
        r.walkDecls(d => {
          let v = d.value.replaceAll(value('tgt'), o.target).replaceAll(value('cs0'), o.target);
          const mWk = /^(var\(--gamut--[\w-]+\)\s+)if\(style\([^)]+\)\s+or\s+style\([^)]+\):([\s\S]+);else:[\s\S]+\)$/.exec(v);
          if (mWk) v = `${mWk[1]}${mWk[2]}`;
          d.value = v;
        });
        extra.push(...entries(r));
        return;
      }
      r.walkDecls(d => {
        let v = d.value.replaceAll(value('tgt'), o.target).replaceAll(value('cs0'), o.target).replaceAll(fitClip, value('cs4')).replaceAll(fitHsc, value('cs3')).replaceAll(fitHst, value('cs5'));
        if (fitSeed) v = v.replaceAll(fitSeed, value('cs2'));
        d.value = v;
      });
      extra.push(...entries(r));
      return;
    } else if (part==='fit-screen' && r.parent.name==='supports' && r.parent.params.trim()==='(color:if(style(--a:b):red))') {
      const fitClip = o.target + ' clamp(0,r,1) clamp(0,g,1) clamp(0,b,1)';
      const fitHsc = 'calc(l/alpha/64) calc(a/alpha/alpha) calc(b/alpha/alpha)';
      if (o.fastInside === false) {
        remove.push(r);
      } else {
        r.walkDecls(d => {
          if (d.prop === P + 'fm1') { d.remove(); return; }
          d.value = d.value
            .replaceAll(value('tgt'), o.target)
            .replaceAll(value('cs0'), o.target)
            .replaceAll(value('fm1'), value('cs4'))
            .replaceAll(fitClip, value('cs4'))
            .replaceAll(fitHsc, value('cs3'));
        });
        extra.push(...entries(r));
      }
      return;
    } else if (part==='wcag-cvd' && r.parent.name==='supports' && isFastIfParams(r.parent.params)) {
      wcagIfRule = r;
      return;
    } else if (pressPart && !patch && r.parent.name==='supports' && isFastIfParams(r.parent.params) && !r.parent.params.includes('-apple-system-body')) {
      pressIfRule = r;
      return;
    } else if (r.parent.name==='supports' && (isFastIfParams(r.parent.params) || ((contrast.includes(part) || pressPart) && isNaryMixParams(r.parent.params)))) {
      remove.push(r);
      return;
    } else if (pressPart && o.input && r.parent.name==='supports' && entries(r).every(([p,v])=>p.startsWith(P+'e') && v.includes('var(--gamut-in,'))) {
      // Only an opaque hex swatch may take this path. The missing-hue
      // override would read the unbound input again on WebKit and Firefox.
    } else if (contrast.includes(part) && r.parent.name==='container' && /--gamut-target/.test(r.parent.params)) {
      hasWideContainer = true;
      const params = r.parent.params;
      const isUnion = params.includes(' or ');
      if (isUnion) { unionRule ??= r; unionRules.push(r); }
      else if (params.includes('display-p3')) p3Rules.push(r);
      else if (params.includes('rec2020')) recRules.push(r);
      r.walkDecls(d=>{
        d.value = stripIdentityMachado(noMachado(d.value, sevProp), idMachado);
        if (part==='brand-repair' && isUnion && d.value.includes('0 0 0/max(l,a))'))
          d.value = collapseBrandObs(d.value, true, idMachado);
        if ((part==='apca-text' || part==='wcag-cvd') && (d.prop===P+'t2' || d.prop===P+'t3')) d.remove();
        if (isUnion && d.value === 'srgb-linear r g b' && baseMap.get(d.prop) === 'initial') d.remove();
      });
      return;
    } else if (!(r.parent.name==='container' && (pressPart || viewing.includes(part)))) {
      extra.push(...entries(r));
      return;
    }
    const other=r.selectors.filter(s=>!owns(s));
    if (other.length) {
      r.selector=other.join(',');
      if (patch && !o.bpc) r.walkDecls(d=>{ d.value=d.value.replaceAll(value('v10'),o.input); });
    }
    else remove.push(r);
  });
  if (unionRule) {
    for (let i = 1; i < unionRules.length; i++) {
      for (const [prop, value] of entries(unionRules[i])) unionRule.append({ prop, value });
      unionRules[i].remove();
    }
    const unionIdMachado = new Set([...idMachado]);
    for (const [p, v] of baseMap) if (v === 'initial') unionIdMachado.add(p);
    unionRule.walkDecls(d => {
      d.value = stripIdentityMachado(d.value, unionIdMachado);
    });
    if ((part==='apca-text' || part==='wcag-cvd') && baseMap.has(P+'t6')) {
      const slopeProp = [...baseMap].find(([,v])=>/^clamp\(0,max\(b\/max\(1e-6,(?:2\*)?r\),/.test(v))?.[0] ?? P+'k36';
      const pairProp = [...baseMap].find(([,v])=>v.startsWith('srgb-linear var(') && v.endsWith(' none'))?.[0] ?? P+'k38';
      const q0 = 'color(from var(--gamut--t0) var('+pairProp+',0)/1)';
      const s0 = color(mix(q0, color(value('t5'), 'none none r')), 'var('+slopeProp+',0) none 0');
      const s1 = color(mix(value('t1'), color(value('t5'), 'none none g')), 'none var('+slopeProp+',0) 0');
      const minSlope = 'color(from '+mix(s0, s1)+' srgb-linear min(r,g) none 0)';
      if (part==='wcag-cvd') {
        const obs2x = mix(color(q0, 'r none 0'), color(value('t1'), 'none r 0'));
        const kept2 = 'color(from '+mix(obs2x, value('kiv'))+' srgb-linear none none calc(min(1,sign(min(r,g) - .5) + 1)*2))';
        unionRule.append({prop:P+'t6', value:'color(from '+mix(minSlope, kept2)+' srgb-linear max(b,r) 0 0)'});
      } else {
        const obs2x = mix(color(q0, 'r none none'), color(value('t1'), 'none r none'));
        const kept2 = 'color(from '+mix(obs2x, color(value('t4'), 'none none g'))+' srgb-linear none none calc(max(0,sign(min(r,g) - b))*2))';
        unionRule.append({prop:P+'t6', value:'color(from '+mix(minSlope, kept2)+' srgb-linear max(b,r) 0 0)'});
      }
    }
    if (part==='brand-repair' && baseMap.has(P+'v1')) {
      const lumProp = [...baseMap].find(([,v])=>/^calc\((?:var\(--gamut--[\w-]+\)\*r \+ var\(--gamut--[\w-]+\)\*g \+ var\(--gamut--[\w-]+\)\*b|r\*\.2126 \+ \.7152\*g \+ \.0722\*b)\)$/.test(v))?.[0] ?? P+'k21';
      const apcaLumProp = [...baseMap].find(([,v])=>/^calc\((?:\((?:var\(--gamut--[\w-]+\)\*r \+ var\(--gamut--[\w-]+\)\*g \+ var\(--gamut--[\w-]+\)\*b|r\*\.2126 \+ \.7152\*g \+ \.0722\*b)\)\*6\.30957e-8|r\*1\.34141e-8 \+ 4\.5126e-8\*g \+ 4\.55551e-9\*b)\)$/.test(v))?.[0];
      const apcaLum = apcaLumProp ? 'var('+apcaLumProp+',0)' : 'calc(var('+lumProp+',0)*6.30957e-8)';
      const toeProp = [...baseMap].find(([,v])=>/^srgb (?:max|clamp)\(0,(?:r\*1055|1055\*r) - \.055/.test(v))?.[0] ?? P+'k24';
      const k79Prop = [...baseMap].find(([,v])=>v==='var(--gamut--v0)')?.[0] ?? P+'k79';
      const k22Prop = [...baseMap].find(([,v])=>v==='srgb-linear clamp(0,r,1) clamp(0,g,1) clamp(0,b,1)')?.[0] ?? P+'k22';
      const lane = c => 'max(.00448,'+c+',.00448 + .741*'+c+',.00348 + .83*'+c+')';
      const wv1 = color(color(mix(
        color('color(from var(--gamut--v0) var('+toeProp+',0)/1)', apcaLum+' none 0'),
        color('color(from color(from var('+k79Prop+') var('+k22Prop+')) var('+toeProp+',0))', 'none '+apcaLum+' 0')),
        lane('r')+' '+lane('g')+' 0'), 'min(r,g) max(r,g) 0');
      unionRule.append({prop:P+'v1', value:wv1});
    }
  }
  if (unionRule && p3Rules.length && recRules.length) {
    const p3Decls = new Map(), recDecls = new Map();
    for (const r of p3Rules) r.walkDecls(d => p3Decls.set(d.prop, d));
    for (const r of recRules) r.walkDecls(d => recDecls.set(d.prop, d));
    for (const [prop, d] of p3Decls) {
      const d2 = recDecls.get(prop);
      if (d2 && d.value === d2.value) {
        unionRule.append({ prop, value: d.value });
        d.remove();
        d2.remove();
      }
    }
    for (const r of [...p3Rules, ...recRules]) if (!r.nodes.length) r.remove();
    // Inline single-use union-only aliases (e.g. --gamut--k024..k033).
    const uMap = new Map(entries(unionRule));
    for (const [prop, val] of [...uMap]) {
      if (!/^--gamut--k0\d+$/.test(prop)) continue;
      const ref = 'var(' + prop + ')';
      const users = [...uMap].filter(([p, v]) => p !== prop && v.includes(ref));
      if (users.length === 1 && users[0][1] === ref) {
        uMap.set(users[0][0], val);
        uMap.delete(prop);
      }
    }
    // Collapse redundant 3rd observer channel in wide bg/fg luminance (b === g at severity 0).
    for (const [prop, val] of [...uMap]) {
      if (prop === P + 't6') continue;
      const m3 = /^(color\(from )?color-mix\(in srgb-linear,(color-mix\(in srgb-linear,color\(from .+? none (?:0|none)(?:\/1)?\),color\(from .+? none .+?\)\)),color\(from .+? none none (?:calc\((?:1\.261914e-7\*|2\*))?var\(--gamut--[\w-]+(?:,0)?\)\)?\)\)(.*)$/.exec(val);
      if (m3) uMap.set(prop, (m3[1] ?? '') + 'color(from ' + m3[2] + ' srgb-linear r g g)' + m3[3]);
    }
    if (part === 'apca-text' && uMap.has(P+'t7') && uMap.has(P+'t8'))
      uMap.set(P+'t8', 'color(from var(--gamut--t7) srgb-linear g .00448 .00448)');
    if (part === 'wcag-cvd' && uMap.has(P+'t8') && uMap.has(P+'t9'))
      uMap.set(P+'t9', 'color(from var(--gamut--t8) srgb-linear g 0 0)');
    if (part === 'theme-solve' && uMap.has(P+'t7') && uMap.has(P+'t8'))
      uMap.set(P+'t8', 'color(from var(--gamut--t7) srgb-linear g .00448 .00448)');
    if (part === 'theme-solve' && uMap.has(P+'t9') && uMap.has(P+'t10'))
      uMap.set(P+'t10', 'color(from var(--gamut--t9) srgb-linear g .00448 .00448)');
    unionRule.removeAll();
    for (const [prop, value] of uMap) unionRule.append({ prop, value });
  }
  for (const r of [unionRule, ...p3Rules, ...recRules]) if (r && r.parent) extra.push(...entries(r));
  if (!layer || !base.length || declarations(base)!==declarations(found))
    throw Error('Missing or modified gamutant rule '+selector);
  for (const r of remove) {
    const parent = r.parent;
    r.remove();
    if (parent && parent.type === 'atrule' && !parent.nodes.length) parent.remove();
  }
  const decls=[...base,...overrides];
  const css = text=>layer.prepend(postcss.parse(text).nodes);
  if (part==='fit-screen' && o.method && o.method!=='css' && !(o.method==='edge-seeker' && o.target==='prophoto-rgb')) {
    css(fit(o));
    return true;
  }
  let rows;
  if (part==='fit-screen') {
    rows=fixedFit(new Map(decls),o,extra);
  } else if (contrast.includes(part)) rows=normal(part,decls);
  else if (pressPart) rows=press(decls,o,patch);
  else rows=view(part,decls,o);
  if (wcagIfRule) {
    const rowsMap = new Map(rows);
    const k39 = [...baseMap].find(([, v]) => v.startsWith('color(from var(--gamut--t0) var(') && (v.endsWith('/1)') || v.endsWith(',0))')))?.[0];
    const pairProp = [...baseMap].find(([, v]) => v.startsWith('srgb-linear var(') && v.endsWith(' none'))?.[0] ?? P + 'k59';
    const q0Expr = k39 ? `var(${k39},0)` : `color(from var(--gamut--t0) var(${pairProp},0)/1)`;
    const k31 = [...baseMap].find(([, v]) => /^clamp\(0,max\(b\/max\(1e-6,(?:2\*)?r\),/.test(v))?.[0] ?? P + 'k31';
    const k94 = entries(wcagIfRule).find(([, v]) => v.includes('style(--gamut--t4:color(srgb-linear 0 0 0)):0'))?.[0] ?? P + 'k94';
    const alphaU = entries(wcagIfRule).some(([p, v]) => p === G + 'text' && v.includes('calc(alpha*r)'));
    const u0 = alphaU
      ? `color(from color-mix(in srgb-linear,${q0Expr},color(from var(--gamut--t5) srgb-linear none none r/1)) srgb-linear none none none/var(${k31},0))`
      : `color(from color-mix(in srgb-linear,${q0Expr},color(from var(--gamut--t5) srgb-linear none none r/1)) srgb-linear var(${k31},0) 0 0)`;
    const hoist = new Map([[P + 't0', P + 't0b'], [P + 't5', P + 't5b'], [P + 't6', P + 't6b'], [G + 'text', P + 'txb']]);
    for (const [orig, bk] of hoist) {
      if (rowsMap.has(orig)) {
        rowsMap.set(bk, rowsMap.get(orig));
        rowsMap.set(orig, `var(${bk})`);
      }
    }
    rows = [...rowsMap];
    wcagIfRule.walkDecls((d) => {
      if (d.prop === P + 't6') {
        d.value = `if(style(${k94}:0) or style(${k94}:1):${u0};else:var(${P}t6b))`;
      } else if (hoist.has(d.prop)) {
        const ei = d.value.indexOf(';else:');
        if (ei >= 0 && d.value.endsWith(')')) d.value = `${d.value.slice(0, ei)};else:var(${hoist.get(d.prop)}))`;
        if (d.prop === G + 'text') {
          const mx = /color-mix\(in srgb-linear,var\(--gamut--k\w+\),(?:color\(from var\(--gamut--t6\) srgb-linear none none none\/calc\(r\*\.5 \+ \.5\)\)|var\(--gamut--t6\))\)/.exec(d.value)?.[0];
          if (mx) {
            d.value = d.value.replaceAll(mx, `var(${P}txm)`);
            wcagIfRule.prepend({ prop: P + 'txm', value: mx });
          }
        }
      }
    });
    extra.push(...entries(wcagIfRule));
  }
  if (pressIfRule) {
    const rowsMap = new Map(rows);
    const next = specializePressIf(entries(pressIfRule), decls, o);
    // Align base k1/cmy1 with @supports(if) where g0 was inlined (since zkReg holds the 7-state flag inside if()):
    // substituting g0Expr into base lets k1/cmy1 share `--gamut--v*b` and dedupTargets factors g0 once into `--gamut--b*`.
    const zkPropInIf = next.find(([, v]) => v.includes('sign(min(r,g,b))'))?.[0];
    const g0BaseVal = zkPropInIf ? rowsMap.get(zkPropInIf) : null;
    if (g0BaseVal && /^lab\(from var\(--gamut--v\d+\) calc\(100 - l\) calc\(a\*-1\) calc\(b\*-1\)\)$/.test(g0BaseVal)) {
      const refZk = `var(${zkPropInIf})`;
      for (const [rp, rv] of rowsMap) {
        if (rp !== zkPropInIf && rv.includes(refZk)) rowsMap.set(rp, rv.replaceAll(refZk, g0BaseVal));
      }
      rowsMap.delete(zkPropInIf);
    }
    pressIfRule.removeAll();
    // Hoist the shared inner stage-1 forward color inside `g2` (`v9`) so base and @supports(if) share `v9b` cleanly.
    for (let i = 0; i < next.length; i++) {
      const [prop, val] = next[i];
      const baseV = rowsMap.get(prop);
      if (!baseV || !val.startsWith('if(') || !val.includes('var(--gamut--es-yn0)')) continue;
      const mG2 = val.match(/if\((style\(--gamut--v\d+:color\(srgb-linear 0 0 0\)\):color\(from var\(--gamut--v\d+\) var\(--gamut--es-yn0\)\/1\));else:(color\(from color-mix\(in srgb-linear,[^;]+?var\(--gamut--e[\da-f]+\)\/1\))\)/);
      if (mG2 && baseV.includes(mG2[2])) {
        const innerProp = P + 'g2s', innerBk = P + 'g2sb';
        rowsMap.set(innerBk, mG2[2]);
        rowsMap.set(innerProp, `var(${innerBk})`);
        rowsMap.set(prop, baseV.replace(mG2[2], `var(${innerProp})`));
        next[i] = [prop, val.replace(mG2[0], `var(${innerProp})`)];
        pressIfRule.append({ prop: innerProp, value: `if(${mG2[1]};else:var(${innerBk}))` });
      }
    }
    for (let [prop, val] of next) {
      if (val.startsWith('if(') && val.endsWith(')') && rowsMap.has(prop)) {
        let depth = 1, splitAt = -1;
        for (let i = 3; i < val.length; i++) {
          if (val[i] === '(') depth++;
          else if (val[i] === ')') depth--;
          else if (depth === 1 && val.startsWith(';else:', i)) { splitAt = i; break; }
        }
        if (splitAt > 0 && val.length - splitAt > 40 && !val.slice(splitAt + 6, -1).includes('if(')) {
          const bk = prop + 'b';
          const elseVal = val.slice(splitAt + 6, -1);
          const canShare = prop === out || elseVal === rowsMap.get(prop);
          if (canShare) {
            rowsMap.set(bk, prop === out ? elseVal : rowsMap.get(prop));
            rowsMap.set(prop, prop === out && o.paperSim ? rowsMap.get(prop) : `var(${bk})`);
            val = `${val.slice(0, splitAt)};else:var(${bk}))`;
          }
        }
      } else if (prop === G + 'cmyk-cmy' && !val.startsWith('if(') && rowsMap.has(prop)) {
        // Non-default TAC (`o.tac !== 3`): hoist shared inner cmy2 expression between base & @supports!
        const mC2 = val.match(/if\((?:style\(--gamut--es-1d\)|style\(--gamut--v\d+:color\(srgb-linear 0 0 1\)\)):var\(--gamut--v\d+\);else:(color\(from color-mix\(in srgb-linear,var\(--gamut--v\d+\),.+?progress\(b,0,\.5\)\))\)/);
        if (mC2 && rowsMap.get(prop).includes(mC2[1])) {
          rowsMap.set(P + 'c2b', mC2[1]);
          rowsMap.set(prop, rowsMap.get(prop).replace(mC2[1], `var(${P}c2b)`));
          val = val.replace(mC2[1], `var(${P}c2b)`);
        }
      }
      pressIfRule.append({ prop, value: val });
    }
    // Compact repeated balanced subexpressions across bound soft-proof rules (zero runtime impact on dist/spectral.css)
    const dedupTargets = [
      /lch\(from var\(--gamut--v\d+\) none none none\/calc\(h\*\.0055\)\)/,
      /lab\(from var\(--gamut--v\d+\) calc\(100 - l\) calc\(a\*-1\) calc\(b\*-1\)\)/,
      /lab\(from var\(--gamut--v9\) calc\(100 - l\) calc\(a\*-1\) calc\(b\*-1\)\)/,
      /l c calc\(h - (?:183\.66\*\(alpha - \.01\)|181\.82\*alpha)\)\/none/,
      /calc\(alpha\*30\*\(l - 50\) \+ 50\) a b\/none/,
      /50 0 0\/clamp\(\.15,\.5 \+ a,\.85\)/,
      /pow\(hypot\(l - 50,a,b\),2\)/,
      /calc\(min\(100,l\)\*\.1 \+ 45\) a b/,
      /min\(1,4\*alpha\/max\(1e-6,r \+ g \+ b\)\)/,
      /l calc\(a\*alpha\) b\/var\(--gamut--e[\da-f]+\)/,
      /l calc\(a\*alpha\) b\/calc\(\.0242\/\(pow\(hypot\(l - 50,a\*alpha,b\),2\) \+ \.0242\)\)/,
      /calc\(alpha\*18\.182\*\(l - 50\) \+ 50\) calc\(a\*18\.182\*alpha\) calc\(b\*18\.182\*alpha\)\/1/,
      /color\(from var\(--gamut--v\d+\) srgb-linear none none none\/calc\(r\*\.5 \+ \.5\)\)/,
      /color-mix\(in lab,lab\(from var\(--gamut--v10\) calc\(55 - \.1\*l\) calc\(a\*-1\) calc\(b\*-1\)\/none\),var\(--gamut--es-wl\)\)/,
      /color\(srgb-linear 0 0 0\)/,
      /\(b - \(\.64334 \+ r\*\(-\.13575 - \.095223\*g\) - \.40479\*g \+ alpha\*\(-1\.2867 \+ r\*\(\.13994 \+ \.091358\*g\) \+ \.39964\*g\)\)\)\/min\(-\.01,-1\.8878 \+ r\*\(\.58587 - \.42486\*g\) \+ 1\.1903\*g \+ alpha\*\(1\.8528 \+ r\*\(-\.58384 \+ \.41511\*g\) - 1\.1733\*g\)\)/,
      /r\*\(-\.468 \+ g\*\(\.588 - \.0655\*b\) \+ \.0584\*b\) \+ g\*\(-1 \+ \.118\*b\) - \.0937\*b/,
      /r\*\(-\.144 \+ g\*\(\.165 - \.25\*b\) \+ \.318\*b\) \+ g\*\(-\.602 \+ \.654\*b\) - b/,
      /max\(0,sign\(min\(r,g \+ \.04,b\)\),min\(max\(0,sign\(r\)\),max\(0,sign\(max\(r,g,b\) - 1\)\)\),min\(max\(0,sign\(g - 1\)\),max\(0,sign\(1 - b\)\)\)\)/,
      /\(-51\.833 \+ alpha\*\(39\.684 \+ alpha\*\(-131\.163 \+ 123\.324\*alpha\)\)\)/,
      /\(-14\.728 \+ alpha\*\(-178\.108 \+ alpha\*\(686\.373 - 479\.1\*alpha\)\)\)/,
      /\(-37\.749 \+ alpha\*\(-92\.11 \+ alpha\*\(-\.924 \+ 112\.068\*alpha\)\)\)/,
      /\(88\.848 \+ alpha\*\(-14\.728 \+ alpha\*\(-89\.054 \+ alpha\*\(228\.791 - 119\.775\*alpha\)\)\)\)/,
      /pow\(1 \+ \.015\*abs\(l - 50\),-2\)/,
      /pow\(1 \+ \.02925\*c,-2\)/,
    ];
    let bIdx = 0;
    for (const re of dedupTargets) {
      let lit = null;
      for (const v of rowsMap.values()) { const m = re.exec(v); if (m) { lit = m[0]; break; } }
      if (!lit) for (const d of pressIfRule.nodes) { const m = re.exec(d.value); if (m) { lit = m[0]; break; } }
      if (!lit) continue;
      let count = 0;
      for (const v of rowsMap.values()) count += v.split(lit).length - 1;
      for (const d of pressIfRule.nodes) count += d.value.split(lit).length - 1;
      const mp = P + 'b' + bIdx;
      const ref = `var(${mp})`;
      if (count * (lit.length - ref.length) <= lit.length + mp.length + 2) continue;
      bIdx++;
      for (const [k, v] of rowsMap) if (v.includes(lit)) rowsMap.set(k, v.replaceAll(lit, ref));
      for (const d of pressIfRule.nodes) if (d.value.includes(lit)) d.value = d.value.replaceAll(lit, ref);
      rowsMap.set(mp, lit);
    }
    rows = [...rowsMap];
    if (!pressIfRule.nodes.length) {
      const parent = pressIfRule.parent;
      pressIfRule.remove();
      if (parent && parent.type === 'atrule' && !parent.nodes.length) parent.remove();
    } else {
      extra.push(...entries(pressIfRule));
    }
  }
  const wide=hasWideContainer ? [] : wideRows(part,decls,rows);
  if (wide.length) {
    extra.push(...wide);
    layer.append(postcss.parse('@container style(--gamut-target:display-p3) or style(--gamut-target:rec2020){'+selector+'{'+declarations(wide)+'}}').nodes);
  }
  css(selector+(pressPart?',.gamut-cmyk-from':'')+'{'+declarations(reachable(rows,extra))+'}');
  sheet.walkRules(':root', r => {
    if (!r.nodes.length) {
      const parent = r.parent;
      r.remove();
      if (parent && parent.type === 'atrule' && !parent.nodes.length) parent.remove();
    }
  });
  return true;
}

// A non-HDR color can still contain fractions of a byte. Only a caller
// promising byte input may discard the shared exponent for those cases.
function extract(sheet,canonical,{space,bytes},postcss) {
  const host='.gamut-color-extract', reader=host+'-read';
  const owns=r=>r.selector.includes(host);
  const roots=s=>{
    const rows=[];
    s.walkRules(r=>{if(owns(r)) rows.push(r);});
    return rows;
  };
  const original=roots(canonical), actual=roots(sheet);
  if (original.length!==actual.length || original.some((r,i)=>r.toString().replaceAll('\n','')!==actual[i].clone({selector:r.selector}).toString().replaceAll('\n','')))
    throw Error('Missing or modified gamutant rule '+host);
  const layer=actual.find(r=>r.parent?.name==='layer').parent;
  const property=G+space+'-', xyz=space==='xyz-d65';
  const picked=r=>new RegExp('\\.gamut-extract-'+space+'(?![\\w-])').test(r.selector);
  const derived=original.find(r=>r.parent?.name==='layer' && r.selector.startsWith(':is('));
  const math=new Map(entries(derived));
  for (const r of original) {
    if (r.parent?.name==='layer' && r.selector===host+','+reader) for (const [k,v] of entries(r)) math.set(k,v);
  }
  derived.each(r=>{
    if (r.type==='rule' && (picked(r) || space==='oklch' && r.selector.includes('extract-oklab')))
      for (const [k,v] of entries(r)) math.set(k,v);
  });
  const publicKeys=xyz?['--gamut-x','--gamut-y','--gamut-z']:
    [...math.keys()].filter(p=>p.startsWith(property) && !p.slice(property.length).includes('-'));
  function prune() {
    const used=new Set(publicKeys);
    if (!bytes) for (const r of original) {
      if (r===derived) continue;
      for (const [,v] of entries(r)) for (const m of v.matchAll(/--gamut--[\w-]+/g)) used.add(m[0]);
    }
    for (const p of used) for (const m of (math.get(p)??'').matchAll(/--gamut-[\w-]+/g)) used.add(m[0]);
    return [...math].filter(([p])=>used.has(p));
  }
  if (!bytes) {
    // Keep the class's full mantissa on non-byte input. Replace the
    // alpha register with the opaque sentinel and remove its tests.
    let alphaProp = null, p2Prop = null;
    for (const r of original) r.walkDecls(d => {
      if (!alphaProp && /mod\(round\((?:1 - )?alpha\*524287\)|mod\(round\(\(1 - alpha\)\*524287\)/.test(d.value)) alphaProp = d.prop;
      if (!p2Prop && /xyz x 0 0\/1\)\s*$|xyz calc\(x\*alpha\)/.test(d.value)) p2Prop = d.prop;
    });
    if (!p2Prop) p2Prop = alphaProp;
    const invAlpha = original.some(r => r.toString().includes('color(xyz 0 0 0)') || r.toString().includes('xyz x 0 0/1'));
    const opaqueVal = invAlpha ? 'color(xyz 0 0 0)' : 'color(xyz 0 1023 511)';
    const opaqueNoneVal = invAlpha ? 'color(xyz none 0 0)' : 'color(xyz none 1023 511)';
    const alphaBitRe = alphaProp && new RegExp('1 - y - z|xyz x 0 0/1|(?<!not )style\\(' + alphaProp + ':color\\(xyz 0 0 0\\)|style\\(' + alphaProp + ':color\\(from var\\([^)]+\\)\\/(?:calc\\()?mod\\([yz],');
    const opaqueTest = 'style(' + p2Prop + ':' + opaqueVal + ')';
    const hasIsByteRel = original.some(r => r.toString().includes('xyz 0 y z/1'));
    const isByteTest = hasIsByteRel
      ? '(not ' + opaqueTest + ') and (not style(' + p2Prop + ':color(from var(' + p2Prop + ') xyz 0 y z/1)))'
      : '(not ' + opaqueTest + ')';
    const isByteShort = p2Prop && invAlpha ? '(not style(' + p2Prop + ':color(xyz 0 0 0)))' : isByteTest;
    const notBytePrefix = p2Prop && isByteTest + ' and ';
    const needsXyz = space !== 'srgb' && space !== 'srgb-linear';
    const needsRaw = ['srgb', 'srgb-linear', 'hsl', 'hwb'].includes(space);
    const numRegSet = new Set();
    canonical.walkAtRules('property', a => {
      let syn = '';
      a.walkDecls('syntax', d => { syn = d.value; });
      if (syn.includes('<number>')) numRegSet.add(a.params.trim());
    });
    const droppedAlphaBits = new Set();
    for (const r of actual) {
      const isIfSupports = r.parent?.type==='atrule' && r.parent.name==='supports' && r.parent.params.trim()==='(color:if(style(--a:b):red))';
      if (r.parent?.name==='layer' && r.selector===derived.selector) {
        r.removeAll().append(postcss.parse('x{'+declarations(prune())+'}').first.nodes);
      } else if (isIfSupports && r.selector===derived.selector) {
        // Keep fast-if --gamut-x/y/z overrides intact.
      } else if (r.selector.startsWith(':is(') || r.selector.startsWith(reader+':')) {
        if (!['srgb-linear', 'hsl', 'hwb'].includes(space)) r.remove();
        else if (r.parent?.type==='atrule' && r.parent.name==='container' && r.parent.params.includes(isByteTest)) {
          r.parent.params = r.parent.params.replace(isByteTest, isByteShort);
        }
      } else {
        const groupedNotByte = [];
        const bitProps = new Set();
        r.walkAtRules('container',a=>{
          const hasAlphaOut = a.nodes?.some(d=>d.type==='decl' && d.prop===G+'alpha');
          if (hasAlphaOut || (alphaBitRe && alphaBitRe.test(a.params))) {
            a.walkDecls(d=>droppedAlphaBits.add(d.prop));
            a.remove();
            return;
          }
          if (a.nodes?.length === 1 && a.nodes[0].type === 'decl' && /^\d+$/.test(a.nodes[0].value) && +a.nodes[0].value > 0) {
            bitProps.add(a.nodes[0].prop);
          }
          if (notBytePrefix && a.params.startsWith(notBytePrefix)) {
            a.params = a.params.slice(notBytePrefix.length);
            a.remove();
            groupedNotByte.push(a);
          } else if (a.params.includes(isByteTest)) {
            a.params = a.params.replace(isByteTest, isByteShort);
          }
        });
        if (groupedNotByte.length) {
          const wrap = postcss.atRule({ name: 'container', params: isByteShort });
          for (const g of groupedNotByte) wrap.append(g);
          r.append(wrap);
        }
        r.walkDecls(d=>{
          if (d.prop===G+'alpha') return d.remove();
          if (!needsXyz && (d.prop===G+'x' || d.prop===G+'y' || d.prop===G+'z')) return d.remove();
          if (!needsRaw && !numRegSet.has(d.prop) && /^var\((--gamut--[\w-]+)\)$/.test(d.value) && numRegSet.has(d.value.slice(4, -1))) return d.remove();
          if (alphaProp && alphaProp !== p2Prop && d.prop === alphaProp) return d.remove();
          if (alphaProp && alphaProp !== p2Prop && d.value.includes('var(' + alphaProp + ')')) return d.remove();
          if (droppedAlphaBits.has(d.prop)) return d.remove();
          if (bitProps.has(d.prop) && d.value === '0') return d.remove();
          if (bitProps.size && d.value.includes('var(--gamut--')) {
            d.value = d.value.replace(/var\((--gamut--[\w-]+)\)/g, (m, k) => bitProps.has(k) ? 'var(' + k + ',0)' : m);
          }
          // Opaque inputs never set the +256 translucent flag or the translucent byte branch.
          if (d.value.includes(' + 256*(1 - max(0,sign(alpha - .999999)))')) {
            d.value = d.value.replace('calc(round(r*255) + 256*(1 - max(0,sign(alpha - .999999))))', 'round(r*255)');
          }
          if (d.value.includes('1 - alpha*max(0,r - 255)')) {
            d.value = d.value.replace(/style\((--gamut--[\w-]+):color\(from var\((--gamut--[\w-]+)\)\/calc\(1 - alpha\*max\(0,r - 255\)\)\)\):1;style\(\1:color\(from var\(\2\)\/1\)\):2;/, 'style($1:color(from var($2)/1)):1;');
          }
          if (d.value.includes('mod(r,256) - 127')) {
            d.value = d.value.replace('mod(r,256) - 127', 'r - 127');
          }
          if (d.value.includes('524287),1024)')) {
            d.value = d.value
              .replace(/style\((--gamut--[\w-]+):2\):color\(from var\(--gamut-in,red\) xyz 0 mod\(round\(\(1 - alpha\)\*524287\),1024\) round\(down,round\(\(1 - alpha\)\*524287\)\/1024\)\/1\);else:color-mix\(in xyz,color\(from var\((--gamut--[\w-]+)\) xyz x none none\/1\),color\(from color\(from var\(--gamut-in,red\) xyz 0 mod\(round\(\(1 - alpha\)\*524287\),1024\) round\(down,round\(\(1 - alpha\)\*524287\)\/1024\)\/1\) xyz none y z\) 0%\)/g,
                'else:color(from var($2) xyz x 0 0/1)')
              .replace(/,color\(from var\(--gamut-in,red\) xyz none mod\(round\((?:\(1 - alpha\)|alpha)\*524287\),1024\) round\(down,round\((?:\(1 - alpha\)|alpha)\*524287\)\/1024\)\/1\)\)/g,
                ',' + opaqueNoneVal + ')')
              .replace(/color\(from var\(--gamut-in,red\) xyz 0 mod\(round\((?:\(1 - alpha\)|alpha)\*524287\),1024\) round\(down,round\((?:\(1 - alpha\)|alpha)\*524287\)\/1024\)\/1\)/g,
                opaqueVal);
            if (invAlpha) {
              d.value = d.value.replace(/color-mix\(in xyz,color\(from color\(xyz 0 0 0\) xyz none y z\/none\),color\(from var\((--gamut--[\w-]+)\) xyz none none none\/calc\(1 - alpha\)\) 0%\)/g,
                'color(from var($1) xyz none none none/calc(1 - alpha))')
                .replace(/xyz calc\(x\*alpha\) y z\/1\)$/, 'xyz calc(x*alpha) 0 0/1)');
            }
          }
        });
      }
    }
    if (alphaProp && alphaProp !== p2Prop) {
      sheet.walkAtRules('property', a => { if (a.params.trim() === alphaProp) a.remove(); });
    }
    sheet.walkRules(':root', r => {
      if (!r.nodes.length) {
        const parent = r.parent;
        r.remove();
        if (parent && parent.type === 'atrule' && !parent.nodes.length) parent.remove();
      }
    });
    return;
  }
  const numRegs = [];
  let pack = P+'a8';
  canonical.walkAtRules('property', a => {
    let syn = '';
    a.walkDecls('syntax', d => { syn = d.value; });
    if (syn.includes('<number>') && numRegs.length < 3) numRegs.push(a.params);
    else if (syn.includes('<color>') && pack === P+'a8' && a.params.startsWith(P+'a')) pack = a.params;
  });
  const xyzOut = ['x','y','z'].map(c => /--gamut--[\w-]+/.exec(math.get(G+c) ?? '')?.[0]);
  for (const r of original) {
    for (const [k, v] of entries(r)) {
      if (!math.has(k) && v.startsWith('max(0,(min(') && v.includes('10.3143002506624') && v.includes('/3294.6')) math.set(k, v);
    }
  }
  const linFast = [...math].filter(([,v])=>v.startsWith('max(0,(min(') && v.includes('10.3143002506624') && v.includes('/3294.6')).map(([k])=>k);
  const lanes = linFast.map(p => /var\((--gamut--[\w-]+)(?:,0)?\)/.exec(math.get(p) ?? '')?.[1]);
  const xyzExprs = [
    `calc(.4123907992659595*var(${linFast[0]},0) + 87881/245763*var(${linFast[1]},0) + 12673/70218*var(${linFast[2]},0))`,
    `calc(.21263900587151036*var(${linFast[0]},0) + 175762/245763*var(${linFast[1]},0) + 12673/175545*var(${linFast[2]},0))`,
    `calc(.01933081871559185*var(${linFast[0]},0) + 87881/737289*var(${linFast[1]},0) + 1001167/1053270*var(${linFast[2]},0))`,
  ];
  for (const r of actual) {
    const other=r.selectors.filter(s=>!s.includes(host));
    if (other.length) r.selector=other.join(',');
    else r.remove();
  }
  const copy=P+'b';
  let css=host+'{'+pack+':color(from var(--gamut-in,red) srgb round(r*255) round(g*255) round(b*255)/1);'+copy+':var('+pack+')}';
  const same=[], child=[], rules=[];
  for (const [i,c] of [...'rgb'].entries()) {
    const lane=P+'b'+c;
    if (lanes[i] && math.has(linFast[i])) math.set(linFast[i], math.get(linFast[i]).replaceAll(lanes[i], lane));
    const terms=[], vars=[];
    for (let b=1; b<256; b*=2) {
      const bit=P+'b'+c+b;
      const test='style('+pack+':color(from var('+copy+') srgb r g b/calc(mod('+c+','+2*b+') - '+(b-1)+')))';
      terms.push('if('+test+':'+b+';else:0)');
      rules.push('@container '+test+'{'+reader+'{'+bit+':'+b+'}}');
      vars.push('var('+bit+',0)');
    }
    const typed=numRegs[i];
    same.push(typed+':calc('+terms.join(' + ')+');'+lane+':var('+typed+')');
    child.push(lane+':calc('+vars.join(' + ')+')');
    if (space==='srgb' || space==='srgb-linear') {
      const p=property+c;
      math.set(p,space==='srgb'?'calc(var('+lane+')/255)':'var('+linFast[i]+')');
      if (!publicKeys.includes(p)) publicKeys.push(p);
    }
    math.set(G+'xyz'[i],xyzExprs[i]);
    if (xyzOut[i]) math.set(xyzOut[i],xyzExprs[i]);
  }
  const supports='(color:if(style(--a:b):red))';
  css+='@supports '+supports+'{'+host+'{'+same.join(';')+'}}@supports not '+supports+
    '{'+rules.join('')+reader+'{'+child.join(';')+'}}';
  css+=host+','+reader+'{'+declarations(prune())+'}';
  layer.append(postcss.parse(css).nodes);
}
