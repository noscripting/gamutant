import{a as v,b as _,c as b,d as k,e as j,f as T,g as E,h as M,i as F,j as I}from"./chunk-NOQGFDZV.mjs";var V=Object.freeze({alpha:k,"not-alpha":j,if:_,"not-if":b,firefox:T,"not-firefox":E,"color-mix-3":M,"not-color-mix-3":F,"not-pct-div":I,guard:`@supports ${v}`});function f(n,t){if(!t.size)return n;let p=n;for(let u=0;u<8;u++){let c=!1;if(p=p.replace(/var\(\s*(--[\w-]+)\s*\)/g,(h,$)=>t.has($)?(c=!0,t.get($)):h),!c)break}return p}function C(n,t){let p=new Map(n.map(s=>[s.name,s])),u=s=>`${s.syntax}\0${s.initial}`,c=new Map,h=(s,i,x=new Set)=>{let d=`${s}\0${i}`;if(c.has(d))return c.get(d);if(x.has(s))return 0;x.add(s);let g=p.get(s),w=g?.expr??"",a=0,m=[...[...w.matchAll(/(?:var|style)\(\s*(--[\w-]+)/g)].map(l=>l[1]),...g?.deps??[]];for(let l of m){if(l===s||!p.has(l))continue;let e=h(l,i,x);e>a&&(a=e)}x.delete(s);let P=t.get(s),S=(P&&u(P)===i?1:0)+a;return c.set(d,S),S},$=new Map;for(let s of n){let i=t.get(s.name);i&&$.set(s.name,Math.max(0,h(s.name,u(i))-1))}return $}function R(n){return n?typeof n=="string"?n:n.at?y(n):`${n.name}: ${n.expr};`:""}function N(n){let t=[...(n.decls??[]).map(R),...(n.blocks??[]).map(y)].filter(Boolean);if(!t.length)return"";let p=t.length===1&&!t[0].includes(`
`)?`${n.selector} { ${t[0]} }`:`${n.selector} {
  ${t.join(`
  `)}
}`;return n.wrap?`${n.wrap} { ${p} }`:p}function y(n){if(!n)return"";if(typeof n=="string")return n;if(n.keyframes){let t=Object.entries(n.stops??{}).map(([p,u])=>{let c=u.map(R).filter(Boolean).join(" ");return`${p} { ${c} }`});return`@keyframes ${n.keyframes} { ${t.join(" ")} }`}if(n.selector)return N(n);if(n.at){let t=[...(n.decls??[]).map(R),...(n.rules??[]).map(N),...(n.blocks??[]).map(y)].filter(Boolean);return t.length?t.length===1&&!t[0].includes(`
`)?`${n.at} { ${t[0]} }`:`${n.at} {
${t.join(`
`)}
}`:""}return""}function L({fnName:n,args:t=[],steps:p=[],result:u,returnType:c="<color>",registers:h=[],paramSteps:$=!1,supports:s=null,fallback:i=null,media:x=[],containers:d=[]},g=null){let w=new Map(h.map(e=>[e.name,e])),a=new Map,m=[];for(let e of p)e.at?m.push(e):e.fnInline?a.set(e.name,f(e.expr,a)):m.push({name:e.name,expr:f(e.expr,a),noEval:e.noEval});let P=f(u,a),O=c?` returns ${c}`:"";if($){let e=[...t];for(let o of m){if(o.at)continue;let r=w.get(o.name);e.push(r&&!o.noEval?`${o.name} ${r.syntax}: ${o.expr}`:`${o.name}: ${o.expr}`)}return`@function ${n}(${e.join(", ")})${O} {
  result: ${P};
}`}let S=g?C(m.filter(e=>!e.at),w):new Map,l=m.map(e=>{if(e.at)return y({...e,decls:(e.decls??[]).map(r=>typeof r=="string"?r:{...r,expr:f(r.expr,a)})});let o=w.get(e.name);if(o&&g&&!e.noEval){let r=g.use(o.syntax,o.initial,S.get(e.name)??0);return`${e.name}: ${r}(${e.expr});`}return`${e.name}: ${e.expr};`});for(let e of d){let o=(e.steps??[]).map(r=>`${r.name}: ${f(r.expr,a)};`);e.result!==void 0&&o.push(`result: ${f(e.result,a)};`),o.length&&l.push(`@container ${e.cond} { ${o.join(" ")} }`)}l.push(`result: ${P};`);for(let e of x){let o=(e.steps??[]).map(r=>`${r.name}: ${f(r.expr,a)};`);e.result!==void 0&&o.push(`result: ${f(e.result,a)};`),o.length&&l.push(`@media ${e.cond} { ${o.join(" ")} }`)}if(s){let e=i!==null?`  result: ${i};
`:"";return`@function ${n}(${t.join(", ")})${O} {
${e}  ${s} {
    ${l.join(`
    `)}
  }
}`}return`@function ${n}(${t.join(", ")})${O} {
  ${l.join(`
  `)}
}`}export{L as a};
