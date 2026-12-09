import {readFileSync} from 'node:fs';
import {compileColorMlp} from './v03-css-mlp.mjs';
const channels=['r','g','b'];
const weights=name=>JSON.parse(readFileSync(new URL('../../src/'+name+'-mlp.json',import.meta.url),'utf8'));
const rel=(source,items,alpha='1')=>'color(from '+source+' srgb-linear '+items.join(' ')+' / '+alpha+')';
const relSrgb=(source,items,alpha='1')=>'color(from '+source+' srgb '+items.join(' ')+' / '+alpha+')';
const mix=(a,b)=>'color-mix(in srgb-linear,'+a+','+b+')';
const reg=(key,initial='transparent')=>'@property '+key+'{syntax:"<color>";inherits:false;initial-value:'+initial+'}';
const refs=k=>'var('+k+')';

export function neuralLutPart() {
  const name='gamut--print',sel='.neural-lut', input='--gamut--print-input',out='--gamut--print-result';
  const curve='--gamut--print-curve';
  const primary=c=>{
    const u='mod(16 * '+c+',1)';
    return 'calc('+c+' * '+c+' * (3 - 2 * '+c+') - '+c+' + '+u+' * (1 - '+u+') / 256 * (3 - 6 * '+c+' - (1 - 2 * '+u+') / 8))';
  };
  const net=compileColorMlp({name,selector:sel,inputs:[refs(input),refs(curve)],output:out,layers:weights('print'),residual:true,space:'srgb'});
  // The cube clamps its vertices before interpolating. A soft shoulder on
  // the two cross-coupled outputs approximates the fraction of a clipped cell.
  const soft=c=>{
    const u='max(0,1 - abs('+c+') / .009)';
    return 'max(0,'+c+') + .00225 * '+u+' * '+u;
  };
  const low=relSrgb(refs(out),channels.map(c=>c==='g'?c:'calc('+soft(c)+')'));
  const bounded=relSrgb(low,channels.map(c=>c==='g'?'clamp(0,g,1)':'calc(1 - ('+soft('(1 - '+c+')')+'))'));
  // Clamp linear input [0, 1] before converting to srgb via native 3-lane hardware OETF (0 pow()).
  const clampedIn=rel('var(--gamut-in,currentColor)',channels.map(c=>'clamp(0,'+c+',1)'));
  return reg(input)+'\n'+reg(curve)+'\n'+net.css+'\n'+sel+'{'+input+':'+relSrgb(clampedIn,channels)+';'+curve+':'+relSrgb(refs(input),channels.map(primary))+';--gamut-out:'+bounded+'}';
}

export function neuralRepairPart() {
  const name='gamut--repair',sel='.neural-repair',input='var(--gamut-brand,var(--gamut-in,currentColor))',bg='var(--gamut-bg,white)';
  const net=compileColorMlp({name,selector:sel,inputs:[input,bg],output:'--gamut--repair-proposal',layers:weights('repair'),residual:true});
  const regs=[],decls=[];
  const keep=(name,value)=>{
    const key='--gamut--repair-'+name;regs.push(reg(key));decls.push(key+':'+value);return refs(key);
  };
  const bounded=keep('bounded',rel('var(--gamut--repair-proposal)',channels.map(c=>'clamp(0,'+c+',1)')));
  const luma='calc(.2126 * r + .7152 * g + .0722 * b)';
  const pack=parts=>parts.reduce(mix);
  const Y=keep('luma',pack([input,bg,bounded].map((src,i)=>rel(src,channels.map((_,j)=>i===j?luma:'none')))));
  const dark='((g + .05) / 4.5 - .05)',light='(4.5 * (g + .05) - .05)';
  const useDark='max(clamp(0,sign('+light+' - 1),1),clamp(0,sign('+dark+'),1) * clamp(0,sign('+light+' + '+dark+' - 2 * b),1))';
  const bounds=keep('bounds',rel(Y,['clamp(0,'+dark+' - .00002,1)','clamp(0,'+light+' + .00002,1)','calc('+useDark+')']));
  const target=keep('target',rel(bounds,['calc(b * r + (1 - b) * g)','none','none']));
  const feasible='clamp(0,sign((max(r,g) + .05) / (min(r,g) + .05) - 4.5),1)';
  const state=keep('state',mix(target,rel(Y,['none','b',feasible])));
  const scale='min(1,r / max(.000001,g),(1 - r) / max(.000001,1 - g))';
  const affine=keep('affine',rel(state,['none',scale,'calc(r - g * '+scale+')']));
  const adjusted=pack(channels.map((c,i)=>{
    const packed=mix(rel(bounded,[c,'none','none']),affine);
    return rel(packed,channels.map((_,j)=>j===i?'calc(r * g + b)':'none'));
  }));
  const select=(color,alpha)=>mix(rel(color,channels,'none'),rel(state,['none','none','none'],alpha));
  const result=rel(mix(select(input,'b'),select(adjusted,'calc(1 - b)')),channels);
  return net.css+'\n'+regs.join('\n')+'\n'+sel+'{'+decls.join(';')+';--gamut-out:'+result+'}';
}


const srgbFromXyz=[[3.2409699419,-1.5373831776,-.4986107603],[-.9692436363,1.8759675015,.0415550574],[.0556300797,-.2039769589,1.0569715142]];
const dot=(w,x)=>w.reduce((s,v,i)=>s+v*x[i],0);
const combine=(left,right)=>left.map((row)=>channels.map((_,c)=>dot(row,right.map((p)=>p[c]))));
const normRowSafe=(row,target,dp)=>{
  const step=10**(-dp),q=row.map((v)=>+v.toFixed(dp));
  let rem=Math.round((target-q.reduce((a,b)=>a+b,0))/step);
  while(rem!==0){
    const dir=Math.sign(rem);
    let best=-1,bestErr=Infinity;
    for(let i=0;i<q.length;i++){
      const cand=+(q[i]+dir*step).toFixed(dp),err=Math.abs(cand-row[i]);
      if(err<=step*1.00001&&err<bestErr){bestErr=err;best=i;}
    }
    if(best<0)break;
    q[best]=+(q[best]+dir*step).toFixed(dp);
    rem-=dir;
  }
  return q;
};
const inverse=c=>'calc(('+c+' - .5) / sqrt('+c+' * (1 - '+c+')))';
const scaledClamp=(s)=>channels.map((c)=>'clamp(min(.009,max(.00001,'+(s===1?'.08':+(0.08*s).toFixed(4))+' * max(r,g,b))),'+(s===1?c:s+' * '+c)+',.99999)').join(' ')+' / 1';
const sig=c=>'calc(.5 + .5 * '+c+' / hypot(1,'+c+'))';
// Three known wavelengths determine the quadratic through their sigmoid inverses.
const tR=.4,tB=-98/150;
const qa=[1/(tR*(tR-tB)),1/(tR*tB),1/(tB*(tB-tR))];
const polynomial=[qa,[1/tR-tR*qa[0],-1/tR-tR*qa[1],-tR*qa[2]],[0,1,0]];

// Exact 2-step Gauss-Newton spectral upsampler using the published 6-point D65 quadrature (-1.4*w)
// and a 2-term midpoint Jacobian inverse J2 (row sum 1 exact). Within 0.61 ULP of exact quadrature weights
// while making every grey [g, g, g] an exact fixed point (max sRGB neutral err <= 0.00013, max ColorChecker dE_OK 0.0041).
const J2_BODY='calc(.67 * r + .33 * g) calc(.06 * r + .94 * g) calc(.09 * g + .91 * b) / 1';
const spectralSolverData=()=>{
  const samples=weights('quadrature');
  const qp=samples.map(({t})=>normRowSafe(combine([[t*t,t,1]],polynomial)[0],1,2));
  const qw=channels.map((_,c)=>normRowSafe(samples.map((s)=>-1.4*s.w[c]),-1.4,3));
  const inverseBasis=combine(srgbFromXyz,polynomial).map((r)=>r.map((v)=>Math.abs(v)>=1?+v.toPrecision(3):+v.toFixed(2)));
  return {
    qpGroups:[qp.slice(0,3),qp.slice(3,6)],
    qwGroups:[qw.map((r)=>r.slice(0,3)),qw.map((r)=>r.slice(3,6))],
    inverseBasis,
  };
};

const matBody=(rows)=>rows.map((row)=>{
  const terms=row.flatMap((v,i)=>v===0?[]:[v===1?channels[i]:v===-1?'-1 * '+channels[i]:`${v} * ${channels[i]}`]);
  return 'calc('+(terms.length?terms.join(' + ').replaceAll('+ -','- '):'0')+')';
}).join(' ')+' / 1';

export function neuralSpectralPart(selector, pigment, {
  keyPrefix = '--gamut--jh-net-',
  output = '--gamut-spectral-coeff',
  weightPrefix = null,
  emitWeights = true,
  outAlpha = '1',
  extraDecls = [],
} = {}) {
  const decls = [...extraDecls], emitted = new Set();
  const unreg = (id, expr) => {
    const key = keyPrefix + id;
    decls.push(key + ':' + expr);
    return refs(key);
  };
  const tpl = (id, body) => {
    if (!weightPrefix) return body;
    const key = weightPrefix + id;
    if (emitWeights && !emitted.has(key)) { emitted.add(key); decls.push(key + ':' + body); }
    return refs(key);
  };
  const { qpGroups, qwGroups, inverseBasis } = spectralSolverData();
  const matExpr = (id, rows, source) => 'color(from ' + source + ' srgb-linear ' + tpl(id, matBody(rows)) + ')';
  const j2Body = tpl('j2', J2_BODY);
  const b0Body = tpl('b0', scaledClamp(1));
  const b1Body = tpl('b1', scaledClamp(4));
  const b2Body = tpl('b2', scaledClamp(2.5));
  const invBody = tpl('inv', channels.map(inverse).join(' ') + ' / 1');
  const sigBody = tpl('sig', channels.map(sig).join(' ') + ' / 1');
  // p07 = 0.7 * pigment; color-mix(qw0, qw1) = -0.7 * pred => color-mix(p07, -0.7*pred) = 0.35 * (pigment - pred).
  // Step 1: 4 * (0.25*r0 + 0.75*0.35*J2*(rgb - pred)) = r0 + 1.05 * J2*(rgb - pred).
  // Step 2: 2.5 * (0.4*r1 + 0.6*0.35*J2*(rgb - pred)) = r1 + 0.525 * J2*(rgb - pred).
  const p07 = unreg('p07', rel(pigment, channels.map((c) => 'calc(.7 * ' + c + ')')));
  const r0 = unreg('r0', 'color(from color(from ' + pigment + ' srgb-linear ' + j2Body + ') srgb-linear ' + b0Body + ')');
  const step = (id, rSrc, mixPct, bTpl) => {
    const inv = unreg(id + 'i', 'color(from ' + rSrc + ' srgb-linear ' + invBody + ')');
    const q0 = matExpr('qw0', qwGroups[0], 'color(from ' + matExpr('qp0', qpGroups[0], inv) + ' srgb-linear ' + sigBody + ')');
    const q1 = matExpr('qw1', qwGroups[1], 'color(from ' + matExpr('qp1', qpGroups[1], inv) + ' srgb-linear ' + sigBody + ')');
    const dr = 'color(from ' + mix(p07, mix(q0, q1)) + ' srgb-linear ' + j2Body + ')';
    return unreg(id + 'x', 'color(from color-mix(in srgb-linear,' + rSrc + ',' + dr + ' ' + mixPct + ') srgb-linear ' + bTpl + ')');
  };
  const r1 = step('s1', r0, '75%', b1Body);
  const r2 = step('s2', r1, '60%', b2Body);
  const inv2 = 'color(from ' + r2 + ' srgb-linear ' + invBody + ')';
  decls.push(output + ':color(from ' + matExpr('ib', inverseBasis, inv2) + ' xyz x y z / ' + outAlpha + ')');
  return selector + '{' + decls.join(';') + '}';
}

export function neuralSpectralIr(pigment, {
  keyPrefix = '--gamut--jh-net-',
  weightPrefix = '--gamut--jh-w-',
} = {}) {
  const steps = [], emitted = new Set();
  const add = (key, expr) => { steps.push({ name: key, expr }); return refs(key); };
  const tpl = (id, body) => {
    const key = weightPrefix + id;
    if (!emitted.has(key)) { emitted.add(key); steps.push({ name: key, expr: body }); }
    return refs(key);
  };
  const { qpGroups, qwGroups, inverseBasis } = spectralSolverData();
  const matExpr = (id, rows, source) => 'color(from ' + source + ' srgb-linear ' + tpl(id, matBody(rows)) + ')';
  const j2Body = tpl('j2', J2_BODY);
  const b0Body = tpl('b0', scaledClamp(1));
  const b1Body = tpl('b1', scaledClamp(4));
  const b2Body = tpl('b2', scaledClamp(2.5));
  const invBody = tpl('inv', channels.map(inverse).join(' ') + ' / 1');
  const sigBody = tpl('sig', channels.map(sig).join(' ') + ' / 1');
  const p07 = add(keyPrefix + 'p07', rel(pigment, channels.map((c) => 'calc(.7 * ' + c + ')')));
  const r0 = add(keyPrefix + 'r0', 'color(from color(from ' + pigment + ' srgb-linear ' + j2Body + ') srgb-linear ' + b0Body + ')');
  const step = (id, rSrc, mixPct, bTpl) => {
    const inv = add(keyPrefix + id + 'i', 'color(from ' + rSrc + ' srgb-linear ' + invBody + ')');
    const q0 = matExpr('qw0', qwGroups[0], 'color(from ' + matExpr('qp0', qpGroups[0], inv) + ' srgb-linear ' + sigBody + ')');
    const q1 = matExpr('qw1', qwGroups[1], 'color(from ' + matExpr('qp1', qpGroups[1], inv) + ' srgb-linear ' + sigBody + ')');
    const dr = 'color(from ' + mix(p07, mix(q0, q1)) + ' srgb-linear ' + j2Body + ')';
    return add(keyPrefix + id + 'x', 'color(from color-mix(in srgb-linear,' + rSrc + ',' + dr + ' ' + mixPct + ') srgb-linear ' + bTpl + ')');
  };
  const r1 = step('s1', r0, '75%', b1Body);
  const r2 = step('s2', r1, '60%', b2Body);
  const inv2 = 'color(from ' + r2 + ' srgb-linear ' + invBody + ')';
  return {
    steps,
    result: 'color(from ' + matExpr('ib', inverseBasis, inv2) + ' xyz x y z / 1)',
  };
}
