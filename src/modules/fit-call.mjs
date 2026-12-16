import { GUARD, IN0, SEED } from './common.mjs';
import { A75, ADAPTIVE_TARGETS, ES_ENC, RAY_FAR, adaptive, adaptiveConstants, edgeSeeker, hexBody, rayTrace, secRows, secVals } from './mapping.mjs';
import { gradientMinde } from './mix.mjs';
export { STEPS } from './mapping.mjs';
// Hardware-ALU Chord-7 OKLab MINDE emitter for dynamic --gamut-fit-screen() (matches modules/hw-alu.mjs
// hwCoreMappersPart() bit-for-bit: 6 halvings + e + b1 secant + t2 Chord-Newton + inFlag directly in var(--_t),
// 5 @property total, 0 CAP_SC, 0 ProPhoto split; ~4.2 KB raw / ~900 B gzipped vs 7,773 B legacy minde()).
export function hwFitMinde(SEED) {
  const AIM = 0.019945, BAND = 0.0001, INV_U = 256, N = 7;
  const w2 = +(1 / 2 ** N).toPrecision(9);
  const T = 'var(--_t)';
  const helperDecls = [
    '--_a:l calc(a*alpha) calc(b*alpha)/alpha;',
    `--_c:${T} clamp(0,r,1) clamp(0,g,1) clamp(0,b,1)/alpha;`,
    `--_s:calc(l/alpha/${INV_U}) calc(a/(alpha*alpha)) calc(b/(alpha*alpha))/alpha;`,
    `--_l:hypot(${2 * INV_U}*alpha*l - 1,(4*alpha - 2)*alpha*a,(4*alpha - 2)*alpha*b);`,
    `--_d:sign(round(to-zero,${+(2 * AIM / BAND).toPrecision(9)} - ${+(2 / BAND).toPrecision(9)}*var(--_l)));`,
  ];
  const atLab = (t) => `oklab(from color-mix(in oklab,var(--_r),${t}) var(--_a))`;
  const testLab = (p) => `color-mix(in oklab,oklab(from color(from ${p} var(--_c)) var(--_s)),var(--_n))`;
  let cur = 'oklab(from var(--_r) l calc(a*.5) calc(b*.5)/.5)';
  for (let k = 0; k < N - 1; k++) {
    const stepW = String(+(0.5 / 2 ** (k + 1)).toPrecision(9)).replace(/^0\./, '.');
    cur = `oklab(from ${testLab(k ? atLab(cur) : cur)} none none none/calc(2*alpha - 1 + ${stepW}*var(--_d)))`;
  }
  const nDecl = `--_n:oklab(from var(--_r) calc((1 - l)/${INV_U}) calc(-1*a) calc(-1*b)/1);`;
  const eDecl = `--_e:oklab(from ${testLab(atLab(cur))} calc(var(--_l)/2) calc(2*alpha - 1) none/1);`;
  const other = atLab(`oklab(from var(--_e) none none none/clamp(.004,a + ${w2}*sign(${AIM / 2} - l),1))`);
  const mixB1 = `color-mix(in oklab,var(--_e),oklab(from ${testLab(other)} none none calc(var(--_l)/2)/none))`;
  const t1Expr = `round(clamp(.002,a + ${w2}*clamp(-1,(${AIM / 2} - l)/max(1e-6,abs(b - l)),1),1),.002)`;
  const invSlope = `${w2}/max(1e-6,2*abs(b - l))`;
  const b1Decl = `--_b:oklab(from ${mixB1} calc(${t1Expr}) calc(${invSlope}) none/1);`;
  const p1 = atLab('oklab(from var(--_b) none none none/l)');
  const mixB2 = `color-mix(in oklab,var(--_b),oklab(from ${testLab(p1)} none none calc(var(--_l))/none))`;
  const fitT2 = `oklab(from ${mixB2} none none clamp(.001,l + clamp(${-w2},(${AIM} - b)*a,${w2}),1)/none)`;
  const inFlag = `oklab(from ${testLab('oklab(from var(--_r) l a b/1)')} none none none/calc(.5 + .5*max(0,sign(${AIM} - var(--_l)))))`;
  const fitTFinal = `oklab(from color-mix(in oklab,${fitT2},${inFlag}) none 0 0/calc(.001/max(b,2*alpha - 1) - .001))`;
  const mappedOpaque = `color(from oklab(from color-mix(in oklab,oklab(from var(--_r) l a b/.001),${fitTFinal}) l a b/1) ${T} clamp(0,r,1) clamp(0,g,1) clamp(0,b,1)/none)`;
  const out = `color(from color-mix(in ${T},${mappedOpaque},color(from ${SEED} ${T} none none none/calc(.5 + alpha/2))) ${T} r g b/calc(2*alpha - 1))`;
  // A bounded producer needs the same polar repair, rounding and
  // alpha handling as the full fit. Only the chroma search is redundant.
  const boundedOut = out.replace(mappedOpaque,
    'color(from oklab(from var(--_r) l a b/1) '+T+' clamp(0,r,1) clamp(0,g,1) clamp(0,b,1)/none)');
  const srcExpr = `oklab(from oklab(from color-mix(in oklab,oklab(from oklch(from ${SEED} l c calc(h)/clamp(0,sign(c - 1e-6),1)) l a b/alpha),oklab(from lch(from ${SEED} l min(c,400) calc(h)) l a b/1e-6)) l a b/calc(max(0,sign(round(l,1e-6)*(1 - round(l,1e-6))))*min(1,4/max(4,hypot(a,b))))) round(l,1e-6) calc(a*alpha) calc(b*alpha)/none)`;
  return {
    regs: ['--_r', '--_n', '--_e', '--_b'],
    noIn0: true,
    srcExpr, inFlag, boundedOut,
    helperDecls,
    decls: [nDecl, eDecl, b1Decl],
    out,
  };
}

// The fit templates and mapping tables are needed only on a live fit.
const FIT_TAG = { screen: 'scr', srgb: 'srgb', 'display-p3': 'p3', rec2020: 'r20', 'a98-rgb': 'a98', 'prophoto-rgb': 'pp' };
const FIT_MCH = { css: 'c', grad: 'g', adaptive: 'a', 'ray-trace': 'r', 'edge-seeker': 'e' };
let fitCache;
export function fitData() {
  if (fitCache) return fitCache;
  const m = hwFitMinde(SEED), gm = gradientMinde({ halvings: 5 }), ad = adaptive(), rt = rayTrace(), es = edgeSeeker();
  const n9 = (x) => +x.toPrecision(9);
  const adHx0 = hexBody(0, 0.5, null), adHxA98 = hexBody(0, 0.5, ES_ENC['a98-rgb'].p);
  const esHx0 = hexBody(`var(--gamut--es-a, ${n9(A75)})`, 0.75, null), esHxA98 = hexBody(`var(--gamut--es-a, ${n9(A75)})`, 0.75, ES_ENC['a98-rgb'].p);
  const kc = Object.fromEntries(Object.keys(ADAPTIVE_TARGETS).map((g) => [g, adaptiveConstants(g, g === 'a98-rgb' ? ES_ENC[g].p : 1)]));
  const sv = Object.fromEntries(['rec2020', 'a98-rgb', 'prophoto-rgb'].map((g) => [g, secVals(g)]));
  const kcDecls = (g) => {
    const kg = g === 'display-p3' ? 'srgb' : g;
    const prec = ['display-p3', 'rec2020', 'a98-rgb'].includes(g) ? 4 : 5;
    return `--gamut--ad-s: ${kc[kg].s}; --gamut--ad-h0: ${kc[kg].h0}; --gamut--ad-hx: ${g === 'a98-rgb' ? adHxA98 : adHx0}; --gamut--ad-p: ${kc[g].p}; ${[0, 1, 2, 3, 4, 5, 6, 7, 8].map((i) => `--gamut--oc${i}: ${+kc[g][`m${i}`].toPrecision(prec)};`).join(' ')}`;
  };
  return (fitCache = { m, gm, ad, rt, es, kc, sv, kcDecls, adHx0, adHxA98, esHx0, esHxA98 });
}
const fitLinOf = (g) => (g === 'srgb' ? 'srgb-linear' : g === 'display-p3' ? 'display-p3-linear' : g);

export function emitFitTagSetup(method, target, tag, data, { mainDecls, p3Decls, r20Decls, ffDecls }) {
  const { m, gm, ad, rt, kc, sv, kcDecls, adHx0, adHxA98, esHx0, esHxA98 } = data;
  const renT = (t) => t.replace(/--(?:gamut-[a-zA-Z0-9_-]+|_[a-z0-9]+)/g, (n) => `${n}_${tag}`);
  const g = target === 'screen' ? 'srgb' : target;
  if (method === 'grad') {
    mainDecls.push(renT(`--gamut--tgt: ${g};`));
    for (const d of gm.helperDecls ?? []) mainDecls.push(renT(d));
    if (target === 'screen') {
      p3Decls.push(renT('--gamut--tgt: display-p3;'));
      r20Decls.push(renT('--gamut--tgt: rec2020;'));
    }
    return;
  }
  if (method === 'css') {
    mainDecls.push(renT(`--_t:${g};`));
    for (const d of m.helperDecls ?? []) mainDecls.push(renT(d));
    if (target === 'screen') {
      p3Decls.push(renT('--_t:display-p3;'));
      r20Decls.push(renT('--_t:rec2020;'));
    }
    return;
  }
  if (method === 'adaptive') {
    mainDecls.push(renT(`--gamut--lin: ${fitLinOf(g)}; ${kcDecls(g)}`));
    for (const d of ad.helperDecls ?? []) mainDecls.push(renT(d));
    if (target === 'screen') {
      p3Decls.push(renT(`--gamut--lin: display-p3-linear; ${kcDecls('display-p3')}`));
      r20Decls.push(renT(`--gamut--lin: rec2020; ${kcDecls('rec2020')}`));
    }
    return;
  }
  if (method === 'ray-trace') {
    const lin = g === 'display-p3' ? 'display-p3-linear' : 'srgb-linear';
    const extra = ['rec2020', 'a98-rgb', 'prophoto-rgb'].includes(g) ? ` ${secRows(g)} --gamut--clip: ${g}; --gamut--rk: ${RAY_FAR};` : '';
    mainDecls.push(renT(`--gamut--lin: ${lin};${extra}`));
    for (const d of rt.helperDecls ?? []) mainDecls.push(renT(d));
    if (target === 'screen') {
      p3Decls.push(renT('--gamut--lin: display-p3-linear;'));
      r20Decls.push(renT(`--gamut--lin: srgb-linear; ${secRows('rec2020')} --gamut--clip: rec2020; --gamut--rk: ${RAY_FAR};`));
    }
    return;
  }
  const kg = g === 'display-p3' ? 'srgb' : g;
  const hx = g === 'a98-rgb' ? `--gamut--ad-hx: ${adHxA98}; --gamut--es-hx: ${esHxA98};` : `--gamut--ad-hx: ${adHx0}; --gamut--es-hx: ${esHx0};`;
  const extra = ['rec2020', 'a98-rgb'].includes(g) ? ` --gamut--fl: srgb-linear; --gamut--dist: ${sv[g].dist}; --gamut--es-a: ${ES_ENC[g].a}; --gamut--es-p: ${ES_ENC[g].p};` : '';
  mainDecls.push(renT(`--gamut--lin: ${fitLinOf(g)}; --gamut--ad-s: ${kc[kg].s}; --gamut--ad-h0: ${kc[kg].h0}; ${hx}${extra}`));
  if (target === 'screen') {
    p3Decls.push(renT('--gamut--lin: display-p3-linear;'));
    r20Decls.push(renT(`--gamut--lin: rec2020; --gamut--ad-s: ${kc.rec2020.s}; --gamut--ad-h0: ${kc.rec2020.h0}; --gamut--fl: srgb-linear; --gamut--dist: ${sv.rec2020.dist}; --gamut--es-a: ${ES_ENC.rec2020.a}; --gamut--es-p: ${ES_ENC.rec2020.p};`));
  }
}

function emitFitItem(method, { k, input, target, externalInput = false }, ren, { m, gm, ad, rt, es }, { mainDecls, r20Decls, ffDecls }) {
  if (method === 'css') {
    if (!externalInput) mainDecls.push(`--_i_${k}:${input};`);
    mainDecls.push(ren(`--_r:${m.srcExpr};`));
    for (const d of m.decls) mainDecls.push(ren(d));
    mainDecls.push(`--gamut-out_${k}:${ren(m.out)};`);
    return;
  }
  if (!externalInput) mainDecls.push(`--gamut-in_${k}: ${input};`);
  mainDecls.push(`--gamut--in0_${k}: ${ren(IN0)};`);
  if (method === 'grad') {
    mainDecls.push(ren('--gamut--src: oklch(from var(--gamut--in0) round(l, 0.000001) calc(min(c, 4) * max(0, sign(l * (1 - l)))) h / none);'));
    for (const d of gm.decls) mainDecls.push(ren(d));
    mainDecls.push(`--gamut-out_${k}: ${ren(gm.out)};`);
    return;
  }
  if (method === 'adaptive') {
    mainDecls.push(ren('--gamut--src: oklch(from var(--gamut--in0) l c h / none);'));
    for (const d of ad.decls) mainDecls.push(ren(d));
    const wideDecls = [ren(`--gamut--ad-p2: ${ad.p2Expr};`), ren(`--gamut--ad-p3: ${ad.p3Expr};`), ren('--gamut--ad-pf: var(--gamut--ad-p3);')];
    if (['rec2020', 'a98-rgb', 'prophoto-rgb'].includes(target)) mainDecls.push(...wideDecls);
    else if (target === 'screen') r20Decls.push(...wideDecls);
    if (target === 'a98-rgb') mainDecls.push(ren(`--gamut--ad-lpf: ${ad.a98Lp};`), ren(`--gamut--ad-ex: ${ad.a98Exit};`));
    mainDecls.push(`--gamut-out_${k}: ${ren(ad.out)};`);
    return;
  }
  if (method === 'ray-trace') {
    mainDecls.push(ren(rt.src));
    for (const d of rt.decls) mainDecls.push(ren(d));
    mainDecls.push(`--gamut-out_${k}: ${ren(rt.out)};`);
    if (rt.ff?.length) ffDecls.push(...rt.ff.map(ren));
    return;
  }
  mainDecls.push(ren(es.src));
  for (const d of es.decls) mainDecls.push(ren(d));
  if (target === 'rec2020') mainDecls.push(ren(es.s2Decl), ren('--gamut--es-sf: var(--gamut--es-s2);'));
  else if (target === 'screen') r20Decls.push(ren(es.s2Decl), ren('--gamut--es-sf: var(--gamut--es-s2);'));
  mainDecls.push(`--gamut-out_${k}: ${ren(es.out)};`);
}

export const fitTagOf = (method, target) => (method === 'css' ? FIT_TAG[target].slice(0, 2) : `${FIT_MCH[method]}_${FIT_TAG[target]}`);

export function emitFitGroup(sel, items, propsOut, { hoistedTags = null, fastInside = null } = {}) {
  const data = fitData();
  const objs = { css: data.m, grad: { ...data.gm, regs: data.gm.fused }, adaptive: data.ad, 'ray-trace': data.rt, 'edge-seeker': data.es };
  const regColor = (name, inh = false) => `@property ${name}{syntax:'<color>';inherits:${inh};initial-value:${inh ? 'transparent' : 'black'}}`;
  const rename = (text, k, regSet, tag, seedVar = 'var(--gamut-in)') => text
    .replaceAll(SEED, seedVar)
    .replace(/--(?:gamut-[a-zA-Z0-9_-]+|_[a-z0-9]+)/g, (name) => (regSet.has(name) ? `${name}_${k}` : `${name}_${tag}`));
  const byMethod = new Map();
  for (const it of items) {
    if (!byMethod.has(it.method)) byMethod.set(it.method, []);
    byMethod.get(it.method).push(it);
  }
  const blocks = [];
  const P3_SUP = '@supports (color: color(display-p3-linear 1 0 0))';
  for (const [method, list] of byMethod) {
    const obj = objs[method];
    const declVars = [...(obj.decls ?? []), ...(obj.ff ?? [])].map((d) => d.match(/^(--[\w-]+):/)?.[1]).filter(Boolean);
    const regSet = new Set(['--gamut-in', '--gamut-out', '--gamut--in0', '--gamut--src', '--gamut--t2', '--gamut--ad-ex', '--gamut--ad-lpf', '--gamut--ad-pf', '--gamut--es-sf', '--_i', '--_r', '--_m', ...declVars, ...obj.regs]);
    const buckets = { mainDecls: [], p3Decls: [], r20Decls: [], ffDecls: [] };
    const guards = [];
    const seenTags = new Set();
    for (const item of list) {
      propsOut.push(regColor(`--gamut-out_${item.k}`, true));
      const baseRegs = item.bounded ? ['--_r'] : obj.noIn0 ? obj.regs : ['--gamut--in0', '--gamut--src', ...obj.regs];
      for (const r of baseRegs) propsOut.push(regColor(`${r}_${item.k}`, false));
      const tag = fitTagOf(method, item.target);
      if (!seenTags.has(tag) && !hoistedTags?.has(tag)) { seenTags.add(tag); emitFitTagSetup(method, item.target, tag, data, buckets); }
      const seedVar = method === 'css' ? 'var(--_i)' : 'var(--gamut-in)';
      const ren = t => rename(t, item.k, regSet, tag, seedVar);
      if (item.bounded) {
        emitFitItem(method,item,ren,{...data,m:{...data.m,decls:[],out:data.m.boundedOut}},buckets);
        continue;
      }
      if (method !== 'css' || item.target === 'screen' || !fastInside?.has(item.k)) {
        emitFitItem(method, item, ren, data, buckets);
        continue;
      }
      // The existing final test returns alpha 1 inside, .5 outside.
      // Share it with the lazy guard. The two stops still run on engines
      // without if(), and the original alpha always comes from the input.
      const {m} = data;
      const key = '--gamut--test_'+item.k, run = '--gamut--run_'+item.k;
      const fast = '--gamut--fast_'+item.k;
      const t = 'var('+key+')';
      propsOut.push(regColor(key));
      buckets.mainDecls.push(key+':'+ren(m.inFlag)+';',run+':;');
      guards.push(fast+':if(style('+key+':oklab(none none none)):var(--_r_'+item.k+');else:initial);',
        run+':if(style('+fast+'):initial;else:);');
      const decls = m.decls.map((v,i)=>i?v.replace(':',':var('+run+') '):v);
      const mapped = m.out.replace(m.inFlag,t).replace('color(from oklab(from color-mix(in oklab,oklab(from var(--_r) l a b/.001)',
        'color(from var('+fast+',oklab(from color-mix(in oklab,oklab(from var(--_r) l a b/.001)')
        .replace(' l a b/1) var(--_t)',' l a b/1)) var(--_t)');
      const local = text=>ren(text).replaceAll('var(--_t_'+tag+')', item.target)
        .replaceAll('_'+item.k+'_'+tag, '_'+item.k);
      emitFitItem(method,item,local,{...data,m:{...m,decls,out:mapped}},buckets);
    }
    const parts = [`${sel} { ${buckets.mainDecls.join(' ')} }`];
    if (guards.length) parts.push('@supports (color:if(style(--a:b):red)){'+sel+'{'+guards.join('')+'}}');
    if (buckets.p3Decls.length) parts.push(method === 'css' || method === 'grad' ? `@media (color-gamut: p3) { ${sel} { ${buckets.p3Decls.join(' ')} } }` : `${P3_SUP} { @media (color-gamut: p3) { ${sel} { ${buckets.p3Decls.join(' ')} } } }`);
    if (buckets.r20Decls.length) parts.push(method === 'css' || method === 'grad' ? `@media (color-gamut: rec2020) { ${sel} { ${buckets.r20Decls.join(' ')} } }` : `${P3_SUP} { @media (color-gamut: rec2020) { ${sel} { ${buckets.r20Decls.join(' ')} } } }`);
    if (buckets.ffDecls.length) parts.push(`@supports (-moz-orient: inline) { ${sel} { ${buckets.ffDecls.join(' ')} } }`);
    blocks.push(`@supports ${GUARD} {\n${parts.join('\n')}\n}`);
  }
  return blocks;
}
