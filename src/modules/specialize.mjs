// Partially evaluate the emitted part, before register selection, sharing and
// renaming. Calls own their arguments. A class has an open cascade, so only
// specialize controls explicitly bound by the application.
import { SEMANTIC_ANCHORS, RAMP_STEPS, HARMONY_DEG, ZCAM_BB_EXP } from './design-system.mjs';
import { bindControls, controlCall } from './bound-controls.mjs';
import { BRADFORD_FWD, BRADFORD_INV, ADAPT_ILLUMINANTS } from './adapt.mjs';
import { xyzMatrixRows, MACHADO_MATRICES } from './common.mjs';
import { packedLight } from './spectral-presets.mjs';
import { SPECTRAL_31_ILLUMINANT_IDS, SPECTRAL_31_BASIS, evalSpectral31Js } from './spectral-31.mjs';

const OUT = '--gamut-out';
const RGB = 'color-mix(in srgb-linear,';
const observers = ['protan', 'deutan', 'tritan'];
const slot = i => '--gamut--v' + i;
const ref = i => 'var(' + slot(i) + ')';
const replace = (decls, fn) => decls.map(([p, v]) => [p, fn(p, v) ?? v]);

// Recover the operands of a binary color-mix, including nested functions.
// Only visit generator output, never authored values.
function operands(expr, head = RGB) {
  if (!expr.startsWith(head) || !expr.endsWith(')')) throw Error('Unexpected selector mix');
  let depth = 0;
  for (let i = head.length; i < expr.length; ++i) {
    if (expr[i] === '(') depth++;
    if (expr[i] === ')') depth--;
    if (!depth && expr[i] === ',') return [expr.slice(head.length, i), expr.slice(i + 1, -1)];
  }
  throw Error('Missing selector operand');
}

function unwrap(value, before, after) {
  if (!value.startsWith(before) || !value.endsWith(after)) throw Error('Unexpected selector envelope');
  return value.slice(before.length, -after.length);
}

function unwrapAlpha(value, space, alphaTail) {
  if (value.startsWith('alpha(from ') && value.endsWith('/' + alphaTail + ')')) {
    return value.slice('alpha(from '.length, -('/' + alphaTail + ')').length);
  }
  return unwrap(value, 'color(from ', ' ' + space + ' r g b/' + alphaTail + ')');
}

function operandsList(expr, head = RGB) {
  if (!expr.startsWith(head) || !expr.endsWith(')')) throw Error('Unexpected selector mix');
  const out = [];
  let depth = 0, start = head.length;
  for (let i = head.length; i < expr.length - 1; ++i) {
    if (expr[i] === '(') depth++;
    if (expr[i] === ')') depth--;
    if (!depth && expr[i] === ',') { out.push(expr.slice(start, i)); start = i + 1; }
  }
  out.push(expr.slice(start, -1));
  return out;
}

function leaves(value, count) {
  const items = operandsList(value);
  if (count === 1) {
    const [a, b] = items;
    if (items.length !== 2 || !a.endsWith('/none)') || !b.includes(' srgb-linear none none none/')) throw Error('Missing selector mask');
    return [a];
  }
  if (items.length === count) return items.flatMap((it) => leaves(it, 1));
  const [a, b] = items;
  const left = Math.ceil(count / 2);
  return [...leaves(a, left), ...leaves(b, count - left)];
}

function toBinaryMix(items) {
  let cur = items;
  while (cur.length > 1) {
    const next = [];
    for (let i = 0; i < cur.length; i += 2) next.push(i + 1 < cur.length ? RGB + cur[i] + ',' + cur[i + 1] + ')' : cur[i]);
    cur = next;
  }
  return cur[0];
}

function pipe(decls, ops) {
  const tokens = new Map(decls);
  return replace(decls, (p, v) => {
    const stage = p === slot(0) ? 0 : p === OUT ? 1 : -1;
    if (stage < 0) return;
    const op = ops[stage];
    const [color, opacity] = operands(v);
    if (op == null) {
      const binarize = (expr) => {
        if (!expr.startsWith(RGB)) return expr;
        const parts = operandsList(expr).map(binarize);
        return parts.length > 2 ? toBinaryMix(parts) : RGB + parts.join(',') + ')';
      };
      const inner = unwrapAlpha(color, 'srgb-linear', 'none');
      const binary = binarize(inner);
      if (binary === inner) return;
      const wrapped = color.startsWith('alpha(from ') ? 'alpha(from ' + binary + '/none)' : 'color(from ' + binary + ' srgb-linear r g b/none)';
      return RGB + wrapped + ',' + opacity + ')';
    }
    const bits = /^color\(srgb-linear ([01]) ([01]) ([01])\/\.1\)$/.exec(tokens.get('--gamut-op-' + op));
    if (!bits) throw Error('Unknown pipe operation ' + op);
    const i = +bits[1] + 2 * bits[2] + 4 * bits[3];
    let rgb = leaves(unwrapAlpha(color, 'srgb-linear', 'none'), 8)[i];
    // Even a passthrough went through arithmetic in the selection tree.
    if (!i) {
      rgb = rgb.startsWith('alpha(from ')
        ? 'color(from ' + rgb.slice('alpha(from '.length, -'/none)'.length) + ' srgb-linear calc(r + 0) calc(g + 0) calc(b + 0)/none)'
        : rgb.replace(' r g b/', ' calc(r + 0) calc(g + 0) calc(b + 0)/');
    }
    const [source, tint] = leaves(unwrap(opacity, 'color(from ', ' srgb-linear none none none/r)'), 2);
    // The zero-weight tint still supplies a missing alpha.
    const unit = (a, w) => RGB + a + ',color(srgb-linear none none none/' + w + '))';
    // A first-stage tint mixes with opaque white. Its output already has
    // an alpha, so the second stage needs no fill for a missing component.
    const alpha = op === 'tint' ? tint : p === OUT && ops[0] === 'tint' ? source
      : RGB + unit(source, 1) + ',' + unit(tint, 0) + ')';
    return RGB + rgb + ',color(from ' + alpha + ' srgb-linear none none none/r))';
  });
}

function observer(decls, kind) {
  const byProp = new Map(decls);
  return replace(decls, (p, v) => {
    if (p !== OUT) return;
    const raw = /^var\((--gamut--[\w-]+)(?:,[^)]+)?\)$/.exec(v);
    const expr = raw ? (byProp.get(raw[1]) ?? v) : v;
    const body = unwrapAlpha(expr, 'srgb-linear', 'calc(alpha*2 - 1)');
    const [rgb] = operands(body);
    const choices = leaves(unwrapAlpha(rgb, 'srgb-linear', 'none'), 3);
    return expr.replace(rgb, choices[observers.indexOf(kind)]);
  });
}

// Match the precision of the actual CSS coefficients, including the
// difference between named arguments and the class's rounded defaults.
// Only compose fixed matrices up to a clamp. A spectral entry must
// retain the signed band clamps unless its input proves the unit cube.
// The observer is a final matrix followed by three explicit clamps.
export function adaptationChains(source, starts, callAt, functions, fold) {
  const plans=new Map();
  let last;
  for (let i=starts.length-1; i>=0; i--) {
    const [at,name,open]=starts[i];
    const white=name==='--gamut-adapt', spectral=name==='--gamut-spectral-31';
    if (!white && !spectral && name!=='--gamut-cvd-sim') { last=null; continue; }
    const call=callAt(source,at,open);
    const got=call && functions[name].read(call.args);
    const input=got?.set?.[0]?.[1];
    if (!input || (white && (!got.meta.from || !got.meta.to))) { last=null; continue; }
    const text=source.slice(at,call.end);
    if (spectral || !last || input!==last.text) {
      const simple=/^var\(\s*--[\w-]+\s*\)$/.test(input);
      const bounded=spectral && !input.includes('--gamut-') && /^rgba?\(\s*(?:[+.-]?\d|calc\(|clamp\()/i.test(input);
      if ((!simple && !bounded) || (!spectral && !white) ||
          (spectral && (got.meta.illuminant==='kelvin' || got.set.slice(1).some(([,v])=>v!=='0')))) {
        last=null;
        continue;
      }
      last={at,text,input,spectral,root:got,bounded,xyz:white ? adaptMatrix(whitesOf(got.meta)) : null};
      continue;
    }
    let xyz=last.xyz;
    if (white) {
      const m=adaptMatrix(whitesOf(got.meta));
      xyz=xyz ? compose(xyz,m) : m;
    }
    let matrix=xyz && (last.spectral || !white) ? fold.toLinearMatrix(xyz) : xyz;
    if (!white) {
      const token=new Map(got.set).get('--gamut-severity') ?? '1';
      if (!got.meta.cvd || !/^[+-]?(?:\d*\.)?\d+(?:e[+-]?\d+)?$/i.test(token)) { last=null; continue; }
      const s=Math.max(0,Math.min(1,Number(token)));
      const m=MACHADO_MATRICES[got.meta.cvd].map((r,i)=>r.map((v,j)=>{
        const id=+(i===j);
        return id+s*Number((v-id).toFixed(5));
      }));
      matrix=matrix ? compose(matrix,m) : m;
    }
    if (!matrix.flat().every(x=>Math.abs(x)<32)) { last=null; continue; }
    plans.set(last.at,false);
    // Chrome carries missing RGB components to the analogous XYZ
    // axes. Keep the first XYZ read even when the last output is RGB.
    if (!white && !last.spectral) matrix=fold.toXYZMatrix(matrix);
    const head=last.root;
    plans.set(at,{...head,set:[['--gamut-in',last.input]],matrix,clip:!white,
      entry:last.spectral ? '--gamut-spectral-31' : '--gamut-adapt',
      ...(last.spectral ? {unitRGB:last.bounded,clipped:!last.bounded && fold.spectralWeights(head.meta.illuminant,matrix)} : {})});
    last=white ? {...last,at,text,xyz} : null;
  }
  return plans;
}

const rowsRGB = matrix=>matrix.map(row=>'calc('+row.map((v,i)=>'rgb'[i]+'*'+(+v.toFixed(10))).join(' + ')+')').join(' ');
const outputSpace=(value,clip)=>clip
  ? 'color(from '+value+' srgb-linear clamp(0,r,1) clamp(0,g,1) clamp(0,b,1))'
  : 'color(from '+value+' xyz x y z)';
const whitesOf = m => [m.fromCss ?? 'color(xyz .95046 1 1.0891)', m.toCss ?? 'color(xyz .9643 1 .8251)'];
const compose = (a,b)=>b.map(row=>row.map((_,i)=>row.reduce((sum,x,k)=>sum+x*a[k][i],0)));

function adaptMatrix(whites) {
  const cones = whites.map(white => {
    const [x, y, z] = unwrap(white, white.startsWith('color(xyz ') ? 'color(xyz ' : 'color(xyz-d65 ', ')').split(' ').map(Number);
    return BRADFORD_FWD.map(([a,b,c]) => a*x + b*y + c*z);
  });
  return BRADFORD_INV.map(row => row.map((_, j) => row.reduce((sum, c, k) =>
    sum + Number(c.toPrecision(5)) * cones[1][k] / cones[0][k] * BRADFORD_FWD[k][j], 0)));
}

function adapt(decls, whites, matrix=adaptMatrix(whites)) {
  const map = new Map(decls);
  const deref = (v) => {
    const m = v && /^var\((--gamut--[\w-]+)\)$/.exec(v);
    return m ? (map.get(m[1]) ?? v) : v;
  };
  const srcDecl = deref(map.get(slot(1))) ?? decls.find(([p, v]) => /^--gamut--v\d+$/.test(p) && /^(?:var\(--gamut--[\w-]+\)\s+)?color\(from var\(--gamut--\w+\) xyz /.test(deref(v)))?.[1];
  const input = srcDecl?.match(/^(?:var\(--gamut--[\w-]+\)\s+)?color\(from (var\(--gamut--\w+\)) xyz /)?.[1];
  if (!input || !matrix.flat().every(Number.isFinite)) throw Error('Unexpected adaptation matrix');
  return replace(decls, (p, v) => {
    if (p !== OUT) return;
    const raw0 = deref(v);
    const raw = /^var\(--gamut--[\w-]+,/.test(raw0) && raw0.endsWith(')') ? raw0.slice(raw0.indexOf(',') + 1, -1) : raw0;
    const carry = raw.slice(raw.lastIndexOf(',color(from '));
    const head = raw.startsWith('alpha(from ') ? 'alpha(from ' : 'color(from ';
    return head + 'color-mix(in xyz,color(from ' + input + ' xyz ' + xyzMatrixRows(matrix, { prec: 10 }) + '/none)' + carry;
  });
}

// Keep all color-mix boundaries and their fallbacks: a zero-weight color
// can supply a missing component. Fold only the scalar share computation.
function mix(decls, shares) {
  const specified = shares.reduce((a,b) => a + (b ?? 0), 0);
  const remainder = Math.max(0, 100 - specified) / Math.max(1, shares.filter(x => x == null).length);
  const weights = Array.from({length:6}, (_, i) => i < shares.length ? shares[i] ?? remainder : 0);
  const total = i => weights.slice(0,i).reduce((a,b) => a + b, 0);
  return replace(decls, (p, v) => {
    if (p === slot('p0')) return '0%';
    const i = weights.findIndex((_, i) => slot(i + 8) === p || ('--gamut--vm' + i) === p);
    if (i >= 0) return String(weights[i]);
    if (!v.startsWith('color-mix(in var(--gamut-space,')) return;
    if (p === OUT) {
      const pct = Math.min(100, Math.round(total(6) * 1000) / 1000);
      return v.replace(/ calc\(min\(100,round\(.*?\)\)\*1%\)/, ' ' + pct + '%').replace(ref('p0'), '0%');
    }
    const k = Number(/,var\(--gamut-([2-6])[,)]/.exec(v)?.[1]);
    if (!k) return;
    const pct = total(k) ? 100 * weights[k - 1] / total(k) : 50;
    return v.replace(/ calc\(\(var\(--gamut--vm?\d+\).*\*100%\)\)$/, ' ' + pct + '%)');
  });
}

// Never skip the first two composites. Keep their normalization of
// powerless channels and hidden RGB. Cut the empty tail of the alpha chain.
function layers(decls, count) {
  const last = Math.max(2, count);
  // Register numbers change when other parts change. Follow the first
  // public layer read by each composite or alpha pair instead.
  return replace(decls, (_, value) => {
    const layer = Number(/var\(--gamut-([1-6]),transparent\)/.exec(value)?.[1]);
    if (value.startsWith('color(from color-mix(in srgb,') && layer > last) return 'transparent';
    if (value.startsWith('color-mix(in srgb,color(from ') && layer === last && last <= 4)
      return 'color(from var(--gamut-' + last + ',transparent) srgb calc(alpha + 0) 0 none/1)';
    if (value.startsWith('color-mix(in srgb,color(from ') && layer > last) return 'transparent';
  });
}

// Only function arguments prove the trailing colors and positions are
// absent. Keep the last active self-mix (including longer-hue interpolation)
// and the validity gate for every position the caller actually supplied.
function interpolate(decls, count) {
  const head = 'color-mix(in var(--gamut-space,oklab),';
  return replace(decls, (p, v) => {
    if (p === slot('p0')) {
      const terms = unwrap(v, 'calc((', ')*200%)').split(' + max(');
      return 'calc((' + terms.slice(0, count).join(' + max(') + ')*200%)';
    }
    if (![0,1,4,2].some(i => slot(i) === p)) return;
    while (v.startsWith(head)) {
      const match = /\*clamp\(0,var\(--gamut--vn0\) - (\d),1\)\*100%\)\)$/.exec(v);
      if (!match || Number(match[1]) < count) break;
      v = operands(v, head)[0];
    }
    return v;
  });
}

// When only slots 1 and 2 are in play the later pairs cannot win.
// Keep the first pair and the black/white escape.
// Both the winner test and the final colors come from the original tree.
function contrast(decls) {
  const xyz = 'color-mix(in xyz,';
  const head = 'color-mix(in srgb,';
  const output = new Map(decls).get('--gamut-text');
  const flags = /var\((--gamut--\w+)\) xyz 0 0 0\/calc\(x - 1\)/.exec(output)?.[1];
  if (!flags) throw Error('Missing contrast mask');
  const reduced = replace(decls, (p, v) => {
    if (p === flags) return operands(operands(v, xyz)[0], xyz)[0];
    if (p === '--gamut-text') {
      // The first group already has the first pair and black/white.
      // Dropping the other group removes the last halving of alpha.
      const [first] = operands(unwrapAlpha(v, 'srgb', 'calc((alpha*80 - 3)/36)'), head);
      const group = unwrapAlpha(first, 'srgb', 'calc(alpha*4)')
        .replace('x*-1 + 1 - y - z', 'x*-1 + 1')
        .replace('1 - x - y - z', '1 - x');
      return v.startsWith('alpha(from ')
        ? 'alpha(from ' + group + '/calc((alpha*160 - 3)/36))'
        : 'color(from ' + group + ' srgb r g b/calc((alpha*160 - 3)/36))';
    }
    if (v.includes('x*.99999')) {
      const threshold = v.slice(v.lastIndexOf(',color(from '));
      const pair = /color\(from var\(--gamut--\w+\) xyz max\(x,y\) none 0(?:\/1)?\)/.exec(v);
      if (!pair) throw Error('Missing first contrast pair');
      return 'color(from ' + xyz + pair[0] + threshold;
    }
    return v.replace(/var\(--gamut-try-3,var\(--gamut-try-4,var\(--gamut-try-5,var\(--gamut-try-6,(white|black)\)\)\)\)/g, '$1');
  });
  // The threshold now has just one consumer. Inline it and let the
  // reachability pass drop the unused registration.
  const [key, threshold] = reduced.find(([, v]) => v.includes('x*.99999'));
  return replace(reduced, (p, v) => p === flags ? v.replace('var(' + key + ')', threshold) : v);
}

// Follow dependencies from all outputs, overrides and guards, so deleted
// branches do not keep registers alive. Pooled bundle registrations belong
// to the sheet trimmer, never to a single specialized rule.
function reachable(decls, extra) {
  const graph = new Map();
  const live = new Set([OUT, '--gamut-text']);
  const scan = v => { for (const m of v.matchAll(/--gamut--[\w-]+/g)) live.add(m[0]); };
  for (const [p, v] of decls) {
    if (p.startsWith("--gamut-") && !p.startsWith("--gamut--")) live.add(p);
    if (!graph.has(p)) graph.set(p, []);
    graph.get(p).push(v);
  }
  for (const [, v] of extra) scan(v);
  for (const p of live) for (const value of graph.get(p) ?? []) scan(value);
  return decls.filter(([p]) => !p.startsWith('--gamut--') || live.has(p));
}

// Unwrap outer `var(--gamut--m*, <fallback>)` wrappers whose fast-if override
// variable is not declared in any surviving rule (stripped when specialized).
function unwrapDeadFastIf(decls, extra) {
  const defined = new Set();
  for (const [p] of decls) defined.add(p);
  for (const [p] of extra) defined.add(p);
  const unwrapOne = (v) => {
    while (v.startsWith('var(--gamut--m') && v.endsWith(')')) {
      const comma = v.indexOf(',');
      if (comma < 0) break;
      const name = v.slice(4, comma).trim();
      if (!/^--gamut--m[0-9a-z]+$/i.test(name) || defined.has(name)) break;
      let depth = 0, closedEarly = false;
      for (let i = 3; i < v.length; i++) {
        if (v[i] === '(') depth++;
        else if (v[i] === ')') {
          depth--;
          if (depth === 0 && i < v.length - 1) { closedEarly = true; break; }
        }
      }
      if (closedEarly || depth !== 0) break;
      v = v.slice(comma + 1, -1);
    }
    return v;
  };
  return decls.map(([p, v]) => [p, unwrapOne(v)]);
}

function specialize(part, values, decls, extra, root) {
  decls = unwrapDeadFastIf(decls, extra);
  let result;
  switch (part) {
    case 'contrast-color':
      if (Number.isInteger(values) && values >= 0 && values <= 2) result = contrast(decls);
      break;
    case 'pipe':
      if (Array.isArray(values) && values.length === 2 &&
          [...values].every(x => x === null || typeof x === 'string')) result = pipe(decls, values);
      break;
    case 'cvd-sim':
    case 'daltonize':
      if (observers.includes(values)) result = observer(decls, values);
      break;
    case 'adapt':
      if (Array.isArray(values) && values.length === 2 && [...values].every(x => ADAPT_ILLUMINANTS.includes(x)))
        result = adapt(decls, values.map(x => root.get('--gamut-' + x)));
      break;
    case 'color-mix':
      if (Array.isArray(values) && values.length >= 1 && values.length <= 6 &&
          [...values].every(x => x === null || Number.isFinite(x) && x >= 0 && x <= 100)) result = mix(decls, values);
      break;
    case 'color-layers':
      if (Number.isInteger(values) && values >= 1 && values <= 6) result = layers(decls, values);
      break;
  }
  if (!result) throw Error('Invalid gamutant specialization for ' + part + ': ' + JSON.stringify(values));
  return reachable(result, extra);
}

// On the unit cube every reflectance row is a convex combination. For
// fixed light and zero metamer shift, integrate the three primaries once.
// Preserve the input barrier, missing-hue correction and fallback for an
// absent variable. The class still accepts independent spectral bands.
const responses = new Map();
function spectralCall(got, inputs, decls, rules) {
  const lamp = got.meta.illuminant;
  if ((!got.unitRGB && !got.clipped) || lamp === 'kelvin' || [...inputs].some(([p,v]) => p !== '--gamut-in' && v !== '0')) return;
  const pins = decls.filter(([,v]) => /^color\(from var\(--gamut--[\w-]+\) srgb-linear r g b(?:\/1)?\)$/.test(v));
  if (pins.length !== 1) return;
  // The spectral call binds only its input, light and metamer shifts.
  // Substrate and pigment are class inputs. Strip their unused aliases
  // from both the normal branch and WebKit's missing-hue repair.
  const raw = 'var(--gamut-in,#808080)';
  const aliases = 'var(--gamut-substrate,var(--gamut-pigment-1,' + raw + '))';
  const bind = (p, v) => v.replaceAll(aliases, raw);
  const atRules = rules.flatMap(rule => {
    const isWkIf = rule.chain.some(([n, p]) => n === 'supports' && /^\(color:\s*if\(style\(--a:\s*b\):\s*red\)\)\s*and\s*\(font:\s*-apple-system-body\)$/.test(p.trim()));
    if (isWkIf) {
      // Collapse WebKit Q3 if() guard back to 0-register color-mix so fused chains keep 1 registration.
      const repair = rule.decls.find(([, v]) => v.includes('color-mix(oklch('));
      if (!repair) return [];
      const m = /(color-mix\(oklch\(.+?\)\))\s*;/.exec(repair[1]);
      if (!m) return [];
      return [{ chain: [['supports', '(font:-apple-system-body)']], decls: [[repair[0], bind(repair[0], m[1])]] }];
    }
    const isOtherIf = rule.chain.some(([n, p]) => n === 'supports' && /^\(color:\s*(?:if\(style\(--a:\s*b\):\s*red\)|color-mix\()/.test(p.trim()));
    if (isOtherIf) return [];
    return [{ ...rule, decls: replace(rule.decls, bind) }];
  });
  const finish = (key, value) => ({
    key, atRules,
    decls: reachable([...decls.filter(([p]) => p !== OUT).map(([p, v]) => [p, bind(p, v)]), [OUT, value]], atRules.flatMap(r => r.decls)),
  });
  if (got.matrix) {
    const pin=pins[0][0];
    const m=got.matrix;
    const cols=got.unitRGB && SPECTRAL_31_BASIS.map(col=>evalSpectral31Js(col,{illuminant:lamp}).lin);
    const value=got.unitRGB
      ? 'color(from var('+pin+') srgb-linear '+rowsRGB(compose([0,1,2].map(i=>cols.map(col=>col[i])),m))+'/1)'
      : got.clipped(pin);
    return finish(JSON.stringify([lamp,m,got.clip]),outputSpace(value,got.clip));
  }
  if (!got.unitRGB) {
    return finish('signed-' + lamp, got.clipped(pins[0][0]));
  }
  if (!responses.has(lamp)) {
    const cols = SPECTRAL_31_BASIS.map(col => evalSpectral31Js(col, { illuminant: lamp }).lin);
    const rows = [0, 1, 2].map(i => cols.flatMap((col, j) => {
      const v = +col[i].toFixed(10);
      return v ? ['rgb'[j] + (v === 1 ? '' : '*' + v)] : [];
    }).join(' + '));
    responses.set(lamp, rows.map(row => 'calc(' + row + ')').join(' '));
  }
  const value = 'color(from var(' + pins[0][0] + ') srgb-linear ' + responses.get(lamp) + '/1)';
  return finish(lamp, value);
}

export function fixedCall(name, got, decls, rules) {
  const part = name.replace(/^--gamut-/, '');
  const inputs = new Map(got.set);
  const extra = rules.flatMap(r => r.decls);
  const bound = controlCall(part, got, decls, rules, reachable);
  if (bound) return bound;
  if (part === 'cam16-fit' && got.spectralInput) {
    // A spectral result has all three coordinates, opaque alpha and a
    // registered output. Use the same projection and in-gamut shortcut
    // as the class. There is no missing hue or alpha to reconstruct.
    const t = 'var(--gamut--gma-tgt)', mix = 'color-mix(in ' + t + ',';
    const value = decls.find(([p]) => p === OUT)?.[1];
    const isA = value?.startsWith('alpha(from ' + mix);
    if (!isA && !value?.startsWith('color(from ' + mix)) return;
    const innerMix = isA
      ? value.slice('alpha(from '.length, value.lastIndexOf(')/') + 1)
      : value.slice(11, value.lastIndexOf(') ' + t + ' r g b/') + 1);
    const [solution] = operands(innerMix, mix);
    const out = unwrapAlpha(solution, t, 'none');
    const fill = extra.find(([,v]) => v.startsWith('color-mix(in xyz,') && (v.includes('oklab(from var(--gamut-in)') || v.includes('srgb-linear calc(r + 0)')))?.[0];
    if (!fill) return;
    const raw = 'var(--gamut-in,transparent)';
    const direct = (p, v) => (p === OUT ? out : v).replaceAll('var(' + fill + ',' + raw + ')', 'var(--gamut-in)');
    const atRules = rules.map(rule => ({ ...rule,
      decls: replace(rule.decls.filter(([p]) => p !== fill && p !== '--gamut--res'), direct),
    })).filter(rule => rule.decls.length);
    return { key: 'opaque-spectrum', decls: reachable(replace(decls, direct), atRules.flatMap(rule => rule.decls)), atRules };
  }
  const isIfRule = (r) => r.chain.some(([n, p]) => n === 'supports' && /if\(style\(--a:\s*b\):\s*red\)\)$/.test(p.trim()));
  if (part === 'contrast-score' && got.project) {
    const y = 'var(--gamut--y-fixed)';
    // Carry Y in alpha inside one expression. Converting a gray triplet
    // through XYZ can move a ratio across the 10-bit rounding boundary.
    const lane = got.project;
    const gray = 'color(from var(--gamut--y-pin) srgb-linear 0 0 0/var(--gamut--y-row))';
    const ratio = '(max(alpha,' + y + ') + .05)/(min(alpha,' + y + ') + .05)';
    const value = 'color(from ' + gray + ' xyz round(clamp(0,(' + ratio + ' - 1)/20*1023,1023)) 0 0/1)';
    const projected = replace(decls,p=>p==='--gamut--rb-t'?value:null);
    const keepAt = rules
      .map((r) => ({ ...r, decls: r.decls.filter(([p]) => p !== '--gamut--rb-t') }))
      .filter((r) => r.decls.length);
    return { key:'wcag', decls:reachable([['--gamut--y-pin',lane],...projected],keepAt.flatMap((r) => r.decls)), atRules: keepAt };
  }
  if (part === 'spectral-31') return spectralCall(got, inputs, decls, rules);
  let values, atRules;
  if (part === 'adapt' && got.meta.from && got.meta.to) {
    atRules = rules.filter((r) => !isIfRule(r));
    const keepExtra = atRules.flatMap((r) => r.decls);
    if (got.clip) {
      const rows=adapt(decls,whitesOf(got.meta),got.matrix);
      const clipped=replace(rows,(p,v)=>p===OUT ? outputSpace(v,true) : v);
      return {key:JSON.stringify(['clip',got.matrix]),decls:reachable(clipped,keepExtra),atRules};
    }
    const whites=whitesOf(got.meta);
    return {key:got.matrix?.flat().join() ?? whites.join(),decls:reachable(adapt(decls,whites,got.matrix),keepExtra),atRules};
  }
  if (part === 'cvd-sim' || part === 'daltonize') {
    values = got.meta.cvd;
    if (values != null) atRules = rules.filter((r) => !isIfRule(r));
  }
  if (part === 'contrast-color' && ![3,4,5,6].some(i => inputs.has('--gamut-try-' + i))) {
    values = 2;
    if (!decls.length) {
      const fallbackRule = rules.find((r) => r.chain.some(([n, p]) => n === 'supports' && p.trim() === 'not (color:contrast-color(red))'));
      if (fallbackRule) {
        decls = fallbackRule.decls;
        atRules = rules.filter((r) => !r.chain.some(([n, p]) => n === 'supports' && /^(?:not )?\(color:contrast-color\(red\)\)$/.test(p.trim())));
      }
    }
  }
  if (part === 'color-interpolate') {
    const n = Number(inputs.get('--gamut-stops'));
    if (n < 8) {
      atRules = rules.filter((r) => !isIfRule(r));
      const keepExtra = atRules.flatMap((r) => r.decls);
      return { key: String(n), decls: reachable(interpolate(unwrapDeadFastIf(decls, keepExtra), n), keepExtra), atRules };
    }
  }
  if (part === 'color-layers') {
    values = Math.max(0, ...Array.from(inputs.keys(), p => Number(p.slice(8))));
    if (values < 1 || values >= 5) return;
    atRules = rules.filter((r) => !isIfRule(r));
  }
  if (part === 'color-mix') {
    values = Array.from({length: Number(inputs.get('--gamut-count'))}, (_, i) => {
      const raw = inputs.get('--gamut-pct-' + (i+1));
      return raw == null ? null : /^(?:\d+\.?\d*|\.\d+)$/.test(raw) ? Number(raw) : NaN;
    });
    if (values.some(x => x !== null && !(x >= 0 && x <= 100))) return;
    // The paint variant overrides base declarations in the same rule.
    if (got.variant === 'paint') decls = [...new Map(decls)];
    atRules = rules.filter((r) => !isIfRule(r));
  }
  if (values == null) return;
  const keepExtra = atRules ? atRules.flatMap((r) => r.decls) : extra;
  return { key: JSON.stringify(values), decls: specialize(part, values, decls, keepExtra), ...(atRules ? { atRules } : {}) };
}

// The app must promise eleven live banks and a fixed lamp. Never
// infer completeness from HTML or from the RGB-only function form.
function bindSpectrum(sheet, canonical, profile) {
  if (!profile || typeof profile !== 'object' || Array.isArray(profile))
    throw Error('Invalid gamutant specialization for spectral-31');
  const { banks, illuminant, mode = 'reflectance' } = profile;
  if (banks !== 11 || mode !== 'reflectance' || !SPECTRAL_31_ILLUMINANT_IDS.includes(illuminant)) return;
  const selector = '.gamut-spectral-31', originals = [];
  const ownsSpectral = (s) => s === selector || s.startsWith(':where(:is(.gamut-spectral-31,');
  canonical.walkRules(rule => {
    if (rule.selectors.some(ownsSpectral)) originals.push(rule.toString());
  });
  let base;
  sheet.walkRules(rule => {
    if (!rule.selectors.some(ownsSpectral)) return;
    const at = originals.indexOf(rule.toString());
    if (at < 0) throw Error('Modified gamutant rule ' + selector);
    originals.splice(at, 1);
    if (rule.parent.name === 'layer' && rule.selectors.includes(selector)) base = rule;
    // The camera modifier needs all of the general graph. Other
    // materials already appear separately in these selector lists.
    rule.selectors = rule.selectors.map(s => ownsSpectral(s) ? '.gamut-spectral-camera:where(' + s + ')' : s);
  });
  if (originals.length || !base) throw Error('Missing gamutant rule ' + selector);
  base.cloneBefore({ selector }).removeAll().append({ prop: OUT, value: packedLight(illuminant) });
}

// The quarter-turn probe selects between two spellings of a live hue.
// For a fixed arc just one spelling survives. Keep the direction in the
// shared zero-color comparison point so missing hue and ties behave as
// in the linked sheet, including when the arc crosses zero.
function bindGradient(sheet, canonical, profile) {
  const {target,hue,easing}=profile ?? {};
  if (easing!==false || Object.keys(profile).length!==3 ||
      !['shorter','longer','increasing','decreasing'].includes(hue) ||
      !['srgb','display-p3','rec2020','a98-rgb','prophoto-rgb'].includes(target))
    throw TypeError('Invalid fit-gradient specialization');
  const selector='.gamut-fit-gradient';
  const rules=root=>{
    const out=[];
    root.walkRules(r=>{ if (r.selector.startsWith(selector)) out.push(r); });
    return out;
  };
  const owned=rules(sheet), source=rules(canonical);
  if (!source.length || source.length!==owned.length || source.some((r,i)=>
      r.toString()!==owned[i].toString() || r.parent.name!==owned[i].parent.name ||
      r.parent.params!==owned[i].parent.params))
    throw Error('Missing or modified gamutant rule '+selector);
  const base=owned.find(r=>r.selector===selector && r.parent.name==='layer');
  const plain=owned.find(r=>r.selector===selector+':not(.gamut-gradient-ease)');
  const stops=new Map(plain.nodes.map(d=>[d.prop,d.value]));
  const phase=base.nodes.find(d=>d.value.includes('var(--gamut-gradient-hue) hue'));
  const turn=phase.value.replace('var(--gamut-gradient-hue)',hue);
  // Each final trial is read twice. Retain its typed checkpoint,
  // deleting only the timing rule and the endpoint switches.
  const names=new Set();
  const tgtDecl=base.nodes.find(d=>d.prop==='--gamut--fg-tgt');
  const mediaTgtProp=tgtDecl?.value.match(/var\((--gamut--m[\da-z]+),srgb\)/)?.[1];
  const g0Decl=base.nodes.find(d=>d.prop==='--gamut--g0');
  const mixMacro=g0Decl?.value.match(/color-mix\(var\((--gamut--m[\da-z]+),0\) 25%\)/)?.[1];
  const shorterMixRe=mixMacro ? new RegExp('color-mix\\(in oklch,oklch\\(from (color-mix\\(var\\(' + mixMacro + ',0\\) (?:calc\\([.\\d]+\\*100%\\)|[.\\d]+%|var\\(--gamut--m[\\da-z]+\\))\\)) l c h\\/none\\),oklch\\(from var\\(--gamut--g0\\) none none none\\)\\)') : null;
  const weights=new Map(base.nodes.filter(d=>/^--gamut--m[\da-z]+$/.test(d.prop) &&
    /^(0|1|\.\d+)$/.test(d.value)).map(d=>[d.prop,d.value]));
  const arcSpace = hue === 'shorter' ? 'oklch' : `oklch ${hue} hue`;
  for (const rule of owned) {
    if (rule===plain) rule.selector=selector;
    const isIfSupports = rule.parent.name==='supports' && /^\(color:\s*if\(style\(--a:\s*b\):\s*red\)\)/.test(rule.parent.params);
    const isWkIf = isIfSupports && rule.parent.params.includes('-apple-system-body');
    if (rule.selector!==selector || ['media','container'].includes(rule.parent.name) ||
        (isWkIf && target!=='rec2020' && target!=='prophoto-rgb')) {
      rule.walkDecls('animation',d=>d.value.split(',').forEach(item=>names.add(item.trim().split(' ')[0])));
      const parent=rule.parent;
      rule.remove();
      if (!parent.nodes.length) parent.remove();
      continue;
    }
    if (isWkIf) {
      rule.walkDecls(d=>{
        d.value = d.value.includes('oklab(0 0 0/0)') ? 'oklab(0 0 0/0)' : 'transparent';
      });
      continue;
    }
    if (isIfSupports) {
      let hiProp = null, mxProp = null, gpProp = null, oaProp = null;
      const mxRepl = hue === 'shorter'
        ? 'in oklch,var(--gamut-gradient-from,black),var(--gamut-gradient-to,white)'
        : `in ${arcSpace},oklch(from var(--gamut-gradient-from,black) l c h),oklch(from var(--gamut-gradient-to,white) l c h)`;
      rule.walkDecls(d=>{
        if (d.value.includes('--gamut-gradient-hue')) {
          if (d.value.includes('var(--gamut-gradient-from')) mxProp = d.prop;
          else if (d.value.includes('not style(--gamut-gradient-hue):oklch') || d.value.includes('var(--gamut-gradient-hue) hue')) hiProp = d.prop;
          d.remove();
        } else if (d.value.startsWith('color(from color-mix(in srgb,var(--gamut-gradient-from')) {
          gpProp = d.prop;
          d.remove();
        }
      });
      if (gpProp) {
        rule.walkDecls(d=>{
          if (d.value.includes(`style(${gpProp}:`)) { oaProp = d.prop; d.remove(); }
        });
        if (oaProp) {
          rule.walkDecls(d=>{
            if (d.value.includes(`style(${oaProp})`)) d.remove();
          });
        }
      }
      rule.walkDecls(d=>{
        if (mxProp) d.value = d.value.replaceAll(`var(${mxProp})`, mxRepl);
        if (hiProp) d.value = d.value.replaceAll(`var(${hiProp})`, arcSpace);
        d.value = d.value.replace(/var\((--gamut--\w+)\)/g,(ref,p)=>weights.get(p) ?? ref)
          .replaceAll('var(--gamut--fg-tgt)',target);
      });
      continue;
    }
    rule.walkDecls(d=>{
      if (d.prop==='--gamut--fg-tgt' || d.value.includes('var(--gamut-gradient-hue)') ||
          (mediaTgtProp && d.prop===mediaTgtProp) || weights.has(d.prop)) return d.remove();
      d.value=d.value.replace('color-mix(in oklch,var(--gamut--g2),var(--gamut--g1))',turn)
        .replace(/var\((--gamut--\w+)\)/g,(ref,p)=>weights.get(p) ?? ref)
        .replaceAll('var(--gamut--fg-tgt)',target);
      if (hue==='shorter') {
        if (shorterMixRe) d.value=d.value.replace(shorterMixRe,'$1');
        d.value=d.value.replace(/calc\(h \+ \(2880\*alpha - 1440\)\*(?:clamp\(0,[.\d]+,1\)|[.\d]+)\)/,'h');
      }
      if (hue==='shorter' && d.prop==='--gamut--g0') d.value='oklab(0 0 0/.5)';
    });
  }
  sheet.walkAtRules('keyframes',a=>{ if (names.has(a.params) && stops.has(a.first.first.prop)) a.remove(); });
}

// A typed marker lets if() avoid evaluating the expensive registers.
// Keep the unguarded declarations as the fallback on engines without if().
function fastInside(sheet, part, canonical, postcss, bound) {
  const press=part==='soft-proof', selector='.gamut-'+part;
  const marker='--gamut--inside-'+part;
  const test='style('+marker+':'+(press?'lab(0 0 0)':'color(srgb 0 0 0)')+')';
  const owns=r=>r.parent.name==='layer' && r.selectors.includes(selector);
  const signature=r=>r.nodes.filter(d=>d.type==='decl').map(d=>d.prop+':'+d.value).join(';');
  let expected,base;
  const bases=[];
  canonical.walkRules(r=>{if(owns(r)) expected=signature(r);});
  sheet.walkRules(r=>{if(owns(r)) { base=r; bases.push(r); }});
  if (!base || !bound && signature(base)!==expected) throw Error('Missing or modified gamutant rule '+selector);
  let first='var(--gamut--v17)', lTProp='--gamut--v10', nL0Prop='--gamut--v12', k1Prop='--gamut--v3', cmy1Prop='--gamut--v4', k0Prop='--gamut--v11', yn0Prop=null, pressStage2Max=9;
  const byProp = new Map(base.nodes.filter(d=>d.type==='decl').map(d=>[d.prop, d.value]));
  const resolveBase = (p) => { const v = byProp.get(p) ?? ''; return v === `var(${p}b)` ? (byProp.get(p + 'b') ?? '') : v; };
  if (press) {
    const cmyVal = resolveBase('--gamut-cmyk-cmy');
    const kVal = resolveBase('--gamut-cmyk-k');
    cmy1Prop = cmyVal.match(/color-mix\(in srgb-linear,var\((--gamut--v\d+)\),/)?.[1] ?? cmy1Prop;
    k1Prop = kVal.match(/color\(from var\((--gamut--v\d+)\)/)?.[1] ?? k1Prop;
    k0Prop = resolveBase(k1Prop).match(/color-mix\(in srgb-linear,var\((--gamut--v\d+)\),/)?.[1] ?? k0Prop;
    const cmy0Prop = resolveBase(cmy1Prop).match(/(?:color\(from|alpha\(from) var\((--gamut--v\d+)\)/)?.[1];
    if (cmy0Prop) first = `var(${cmy0Prop})`;
    for (const [p] of byProp) {
      if (!/^--gamut--v\d+$/.test(p)) continue;
      const rv = resolveBase(p);
      if (rv.includes('--gamut-bpc')) lTProp = p;
      if ((rv.startsWith('lab(from color(from var(') || rv.startsWith('color-mix(in lab,lab(from color(from var(')) && rv.includes('calc(55 - .1*l)')) nL0Prop = p;
    }
    yn0Prop = resolveBase(nL0Prop).match(/color\(from var\((--gamut--v\d+)\)/)?.[1] ?? null;
    const ltIdx = Number(lTProp.slice('--gamut--v'.length));
    if (Number.isFinite(ltIdx)) pressStage2Max = ltIdx - 1;
  }
  const yn0InStage2 = press && yn0Prop && /^--gamut--v(\d+)$/.test(yn0Prop) && Number(yn0Prop.slice('--gamut--v'.length)) <= pressStage2Max;
  const nL0Raw = press ? resolveBase(nL0Prop) : '';
  const nL0Prefix = 'color-mix(in lab,', nL0Suffix = '/none),var(--gamut--es-wl))';
  const nL0Flag = (nL0Raw.startsWith(nL0Prefix) && nL0Raw.endsWith(nL0Suffix))
    ? `${nL0Raw.slice(nL0Prefix.length, -nL0Suffix.length)})`
    : `var(${nL0Prop})`;
  if (press && nL0Raw.includes('--gamut--es-wl') && nL0Flag === `var(${nL0Prop})`) throw Error('Missing pure nL0: ' + nL0Raw);
  const flag=press
    ? 'lab(from color-mix(in lab,'+nL0Flag+',lab(from var('+lTProp+') calc(45 + .1*l) a b)) 0 0 0/calc(1 - max(0,sign(hypot(l - 50,.1*a,.1*b) - .0025))))'
    : 'color(from var(--gamut--v1) srgb 0 0 0)';
  let pressIfMap = null, pressZkProp = null, pressG0Val = null;
  if (press) {
    sheet.walkRules(r => {
      if (pressIfMap) return;
      if (r.parent?.type === 'atrule' && r.parent.name === 'supports' && /^\(color:\s*if\(style\(--a:\s*b\):\s*red\)\)$/.test(r.parent.params.trim()) && r.selectors.includes(selector)) {
        pressIfMap = new Map(r.nodes.filter(d => d.type === 'decl').map(d => [d.prop, d.value]));
        pressZkProp = [...pressIfMap].find(([, v]) => v.includes('sign(min(r,g,b))'))?.[0] ?? null;
        const rawG0 = pressZkProp ? byProp.get(pressZkProp) : null;
        if (rawG0 && /^lab\(from var\(--gamut--v\d+\) calc\(100 - l\) calc\(a\*-1\) calc\(b\*-1\)\)$/.test(rawG0)) pressG0Val = rawG0;
      }
    });
  }
  const inlineG0 = (v) => (pressZkProp && pressG0Val && v.includes(`var(${pressZkProp})`) ? v.replaceAll(`var(${pressZkProp})`, pressG0Val) : v);
  const guard=(yes,no)=>'if('+test+':'+yes+';else:'+no+')';
  const guardDecls = (rule) => {
    const out = [];
    const usePressIf = press && rule === base && pressIfMap;
    rule.walkDecls(({prop,value})=>{
      if (press && prop==='--gamut-cmyk-cmy') {
        let src = (usePressIf && pressIfMap.has(prop)) ? pressIfMap.get(prop)
          : (value === 'var(--gamut-cmyk-cmyb)' ? (byProp.get('--gamut-cmyk-cmyb') ?? value) : value);
        if (src.includes('var(--gamut-cmyk-cmyb)') && byProp.has('--gamut-cmyk-cmyb')) src = src.replaceAll('var(--gamut-cmyk-cmyb)', byProp.get('--gamut-cmyk-cmyb'));
        if (src.includes('var(--gamut--c2b)') && byProp.has('--gamut--c2b')) src = src.replaceAll('var(--gamut--c2b)', byProp.get('--gamut--c2b'));
        const needle = 'color(from color-mix(in srgb-linear,var(' + cmy1Prop + '),';
        const a = src.indexOf(needle);
        if (a < 0) throw Error('Missing press update');
        let depth = 0, b = -1;
        for (let i = a + 'color('.length - 1; i < src.length; i++) {
          if (src[i] === '(') depth++;
          else if (src[i] === ')' && --depth === 0) { b = i + 1; break; }
        }
        if (b <= a) throw Error('Missing press update');
        out.push(prop+':'+src.slice(0,a)+guard(first,src.slice(a,b))+src.slice(b));
      } else if (press ? (prop !== yn0Prop && /^--gamut--v(\d+)$/.test(prop) && Number(prop.slice('--gamut--v'.length)) <= pressStage2Max) : /^--gamut--v[23467]$/.test(prop)) {
        const fallback=press && prop===k1Prop?'var('+k0Prop+')':press && prop===cmy1Prop?first:'transparent';
        const expr = (usePressIf && pressIfMap.has(prop)) ? pressIfMap.get(prop) : inlineG0(value);
        out.push(prop+':'+guard(fallback,expr));
      }
    });
    return out;
  };
  const overrides=[marker+':'+flag,...(press ? guardDecls(base) : bases.flatMap(guardDecls))];
  if (overrides.length!==(press?pressStage2Max+3-(yn0InStage2?1:0):part==='palette-step'?3:4)) throw Error('Unexpected interior registers for '+part);
  const blocks=[selector+'{'+overrides.join(';')+'}'];
  if (press) {
    sheet.walkRules(r=>{
      if (r===base) return;
      const isContainer = r.parent?.type==='atrule' && r.parent.name==='container' && r.selectors.includes(selector);
      const isPressClass = r.parent?.name==='layer' && r.selectors.some(s=>s.startsWith(selector+'.gamut-press-'));
      if (!isContainer && !isPressClass) return;
      const extra = guardDecls(r);
      if (!extra.length) return;
      const ruleText = r.selector+'{'+extra.join(';')+'}';
      blocks.push(isContainer ? '@container '+r.parent.params+'{'+ruleText+'}' : ruleText);
    });
  }
  base.parent.append(postcss.parse('@supports (color:if(style(--x:y):red;else:blue)){@property '+marker+
    '{syntax:"<color>";inherits:false;initial-value:transparent}'+blocks.join('')+'}').nodes);
}

// Match declaration lists before splitting shared selectors. Public output
// registrations may also be used by a different part in the same bundle.
function solveRules(sheet,canonical,selector) {
  function read(root) {
    const rows=[];
    root.walkRules(rule=>{
      for(const sel of rule.selectors) if(sel===selector || sel.startsWith(selector+'.') || sel.startsWith(selector+':'))
        rows.push({rule,sel});
    });
    return rows;
  }
  const signature=rows=>JSON.stringify(rows.map(({rule,sel})=>[
    sel,rule.parent.name,rule.parent.params,rule.nodes.map(d=>[d.prop,d.value,d.important]),
  ]));
  const rows=read(sheet);
  if(!rows.length || signature(rows)!==signature(read(canonical)))
    throw Error('Missing or modified gamutant rule '+selector);
  return rows;
}

// The palette uses two triples. Each packed distance owns exactly one
// non-missing channel, including when it is zero. Keep the same alpha
// so the other pairs retain their weights during premultiplication.
function activePairs(value,count,alpha,aliases) {
  const parts=operandsList(value,'color-mix(');
  const nary=parts.length===3;
  const raw=nary ? parts : [...operands(parts[0],'color-mix('), parts[1]];
  const lanes=raw.map((pair,k)=>{
    const expanded=aliases ? pair.replace(/var\((--gamut--k[\w-]+)(?:,[^)]+)?\)/g,(m,p)=>aliases.get(p)??m) : pair;
    const slots=[...expanded.matchAll(/var\(--gamut--t(\d+)\)/g)];
    if(slots.length!==2) throw Error('Unexpected palette pair');
    if(slots.every(m=>+m[1]<=count)) return pair;
    return 'oklab('+['none','none','none'].with(k,'0').join(' ')+'/'+alpha+')';
  });
  return nary
    ? 'color-mix('+lanes.join(',')+')'
    : 'color-mix(color-mix('+lanes[0]+','+lanes[1]+'),'+lanes[2]+')';
}
function bindPalette(rows,o,drop) {
  drop.add('--gamut-palette-audit');
  const {colors:n,bg,lc}=o;
  if(Object.keys(o).length!==3 || !Number.isInteger(n) || n<2 || n>5 ||
      typeof bg!=='string' || !/^#[\da-f]{3}(?:[\da-f]{3})?$/i.test(bg) || !Number.isFinite(lc) || lc<=0 || lc>108)
    throw Error('Invalid gamutant specialization for palette-solve');
  const hex=bg.length===4 ? bg.slice(1).replace(/./g,'$&$&') : bg.slice(1);
  const [r,g,b]=hex.match(/../g).map(h=>parseInt(h,16)/255).map(x=>x<=.04045?x/12.92:((x+.055)/1.055)**2.4);
  const y=.2126*r+.7152*g+.0722*b;
  if(Math.abs(y-.342)<1e-6) throw Error('Ambiguous gamutant palette polarity');
  const dark=+(y<.342);
  const base=Math.max(.005,y)**(.56+.09*dark);
  const aim=Math.min(1,Math.max(0,base+(2*dark-1)*Math.max(.1,lc/114+.032)+.01*dark)**(1.754-.141*dark));
  const target=dark*.5+.005+.495*(dark+(1-2*dark)*aim);
  const keptK = new Set(), dropK = new Set(), aliases = new Map();
  for(const {rule,sel} of rows) {
    if(sel!=='.gamut-palette-solve') continue;
    rule.walkDecls(d=>{
      if(/^--gamut--k[\w-]+$/.test(d.prop)) aliases.set(d.prop, d.value);
      const out=Number(/^--gamut-out-(\d+)$/.exec(d.prop)?.[1]);
      if(!Number.isFinite(out)) return;
      for(const m of d.value.matchAll(/--gamut--k[\w-]+/g)) (out>n ? dropK : keptK).add(m[0]);
    });
  }
  for(const k of keptK) dropK.delete(k);
  for(const {rule,sel} of rows) {
    if(sel.endsWith('.gamut-palette-audit')) { rule.remove(); continue; }
    if(rule.parent?.type==='atrule' && rule.parent.name==='supports' && /\(color:\s*color-mix\(/.test(rule.parent.params)) {
      const parent = rule.parent;
      rule.remove();
      if (!parent.nodes.length) parent.remove();
      continue;
    }
    const aux = sel !== '.gamut-palette-solve';
    const isMoz = rule.parent?.type==='atrule' && rule.parent.name==='supports' && rule.parent.params.includes('-moz-orient');
    rule.walkDecls(d=>{
      const t=Number(/^--gamut--t(\d+)$/.exec(d.prop)?.[1]);
      const out=Number(/^--gamut-out-(\d+)$/.exec(d.prop)?.[1]);
      if(out>n) drop.add(d.prop);
      if(out>n || t>n && t<=6 || n<=3 && t>=8 || aux && dropK.has(d.prop)) return d.remove();
      if(!aux && /^--gamut--k[\w-]+$/.test(d.prop)) {
        const refT = /^oklab\(from var\(--gamut--t(\d+)\)/.exec(d.value);
        if(refT && +refT[1]>n && +refT[1]<=6) return d.remove();
      }
      if(t===0) d.value = isMoz
        ? 'color(srgb-linear '+target+' 0 0/'+(.25+dark*.5)+')'
        : 'color(srgb-linear none none none/'+target+')';
      if(t>=7 && t<=11) d.value=activePairs(d.value,n,dark?.61:.7,aliases);
      if(t===12 && n>3) {
        // Rewrite the inlined t8 triple (t4,t5),(t4,t6),(t5,t6) inside t12 so removed t5/t6 slots are never referenced.
        const head = 'color-mix(color-mix(oklab(from ';
        const tail = ' calc(l + a) calc(l + b) calc(a + b)),';
        const i0 = d.value.indexOf(head), i1 = d.value.indexOf(tail);
        if (i0 >= 0 && i1 > i0) {
          const inner = d.value.slice(i0 + head.length, i1);
          d.value = d.value.slice(0, i0 + head.length) + activePairs(inner, n, dark ? .61 : .7, aliases) + d.value.slice(i1);
        }
      }
      if(n<=3 && aux) {
        if(/color-mix\(oklab\(from var\(--gamut--t7\) [lab0 ]+\),var\(--gamut--t\d+\)\)/.test(d.value)) {
          // No cross-triple conflicts. Undo the final half-weight mix.
          d.value=d.value.replace(/color-mix\((oklab\(from var\(--gamut--t7\) [lab0 ]+\)),var\(--gamut--t\d+\)\)/,'$1');
        }
        if(d.value.includes('562.5') || d.value.includes('14850')) {
          d.value=d.value.replaceAll('562.5','281.25').replaceAll('14850','7425');
        }
      }
    });
  }
}

// Along a neutral, zero-severity ray all observers agree. The .28
// background alpha is part of the emitted solver's premultiplied mix.
function bindTheme(rows,o,paths,drop,postcss) {
  const key=/^oklab\(\s*var\(\s*(--[\w-]+)\s*\)\s+0\s+0\s*\)$/.exec(o.fg)?.[1];
  const bg=Number(/^oklab\(\s*([\d.]+)\s+0\s+0\s*\)$/.exec(o.bg)?.[1]);
  const [lo,hi]=paths?.[key]??[];
  if(!key || key.startsWith('--gamut-') || typeof o.fg!=='string' || typeof o.bg!=='string' || Object.keys(o).length!==4 || o.severity!==0 || !Number.isFinite(o.lc) ||
      !(o.lc>=40 && o.lc<=55 && bg>=.96 && bg<=1 && lo>=.7 && hi<=.79 && hi-lo>=.01 && hi-lo<=.040001))
    throw Error('Invalid gamutant specialization for theme-solve');
  const gray=l=>(1.055*l**1.25-.055)**2.4;
  const target=(o.lc+2.7)/114;
  const pair=l=>{
    const delta=2*(.28*gray(bg)**.56-gray(l)**.57)/1.28;
    const pull=1.8*Math.max(0,target-delta);
    const t=pull/(.954-target+pull);
    return [l*(1-t),bg+(1-bg)*t];
  };
  const mid=(lo+hi)/2,width=(hi-lo)/2;
  const a=pair(lo),b=pair(mid),c=pair(hi);
  const x='((clamp('+lo+',var('+key+'),'+hi+') - '+mid+')/'+width+')';
  const selector='.gamut-theme-solve';
  const result=postcss.rule({selector});
  for(const [k,prop] of ['--gamut-fg-out','--gamut-bg-out'].entries()){
    const l='calc('+b[k]+' + '+x+'*('+((c[k]-a[k])/2)+' + '+x+'*'+((c[k]+a[k])/2-b[k])+'))';
    result.append({prop,value:'color(from oklab('+l+' 0 0) srgb-linear r g b)'});
    drop.add(prop);
  }
  rows[0].rule.before(result);
  for(const {rule} of rows) {
    const keep=rule.selectors.filter(s=>s!==selector);
    if(keep.length) rule.selectors=keep;
    else rule.remove();
  }
}
// Use the same role coordinates for constant colors and live relative
// colors. Only the explicit profile fixes these controls. The system
// class on its own always retains all its media and cascade inputs.
function fixedSystem(sheet,canonical,p,drop,fold) {
  const {scheme,contrast,target,harmony,brand}=p;
  const boost={srgb:1,'display-p3':1.14,rec2020:1.2};
  const angle=new Map(HARMONY_DEG).get(harmony);
  if(!['light','dark','light-dark'].includes(scheme) || !['normal','high'].includes(contrast) ||
      !Object.hasOwn(boost,target) || typeof target!=='string' || !angle ||
      Object.keys(p).some(k=>!['scheme','contrast','target','harmony','brand'].includes(k)) ||
      Object.hasOwn(p,'brand') && typeof brand!=='string')
    throw Error('Invalid gamutant specialization for system');
  const seed=brand===undefined?null:fold(brand,target);
  const selector='.gamut-system';
  const rows=solveRules(sheet,canonical,selector);
  const card=solveRules(sheet,canonical,'.gamut-card')[0].rule;
  const mods=new Set();
  canonical.walkRules(r=>{for(const s of r.selectors) if(s.startsWith(selector+'-'))mods.add(s)});
  for(const sel of mods) rows.push(...solveRules(sheet,canonical,sel));
  const base=rows.find(({sel,rule})=>sel===selector && rule.parent.name==='layer').rule;
  for(const {rule,sel} of rows) if(rule!==base){
    const others=rule.selectors.filter(s=>s!==sel);
    if(others.length) rule.selectors=others;
    else {
      const parent=rule.parent;
      rule.remove();
      if(!parent.nodes.length) parent.remove();
    }
  }
  const high=contrast==='high', bs=boost[target];
  const n=v=>String(+v.toFixed(8)).replace(/^(-?)0\./,'$1.');
  const sys=k=>'--gamut-sys-'+k;
  const t=i=>'--gamut--t'+i;
  const ref=i=>'var('+t(i)+')';
  const fit=c=>'color(from '+c+' '+(seed?target+' clamp(0,r,1) clamp(0,g,1) clamp(0,b,1)':'var(--gamut--k93)')+')';
  const brandVar='var(--gamut-brand,#2563eb)';
  const dot='r*.2126 + .7152*g + .0722*b';
  const lab=(src,coords)=>fit('oklab(from '+src+' '+coords.join(' ')+'/1)');
  const hue=base.nodes.find(d=>d.prop===t(0)).value;
  const set=(o,k,v)=>{o[sys(k)]=v};
  const direction=seed?hue.replace(brandVar,()=>brand):ref(0);
  function roles(dark){
    const dir=dark?1:-1, sign=high?dir:0;
    const o={};
    const tone=(l,c)=>seed?seed.tone(l,c):lab(ref(0),[n(l),'calc(a*'+n(c)+')','calc(b*'+n(c)+')']);
    for(const [step,l,c] of RAMP_STEPS)
      set(o,step,tone(dark?+Math.pow(l,ZCAM_BB_EXP).toFixed(2):l,c*(dark?1.08:1)*bs));
    for(const [k,l,d,shift] of [['bg',.98,.16],['surface',.95,.21],['surface-raised',.99,.27],
        ['border',.8,.34,.32],['ink',.18,.96,.18],['ink-muted',.43,.77,.13]])
      set(o,k,tone((dark?d:l)+(high?(shift?shift*dir:dark?-.06:.02):0),high?0:.01));
    const c=(dark?1.06:1)*bs, limit=(dark?.525:.162)-(high?(dark?.045:.02):0);
    const ink=src=>'color(from color(from '+src+' srgb-linear r g b/max(0,sign('+dot+' - .28))) srgb'+
      ' calc(1 - alpha)'.repeat(3)+'/1)';
    function accent(rot,i,k) {
      const src=fit('oklch(from '+(brand??brandVar)+' clamp(0,l,1) '+(c===1?'c':'calc(c*'+n(c)+')')+
        (rot?' calc(h + '+rot+')':' h')+'/1)');
      const y='color(from '+src+' srgb-linear r g b/calc('+dot+'))';
      const mix='color(from '+y+' srgb-linear r g b/min(1,'+n(limit)+'/max(1e-6,'+(dark?'1 - alpha':'alpha')+')))';
      const repaired=fit('color(from '+mix+' srgb-linear '+[...'rgb'].map(x=>'calc(alpha*'+x+(dark?' + 1 - alpha':'')+')').join(' ')+'/1)');
      if(seed) {
        const {coords,on}=seed.accent(c,rot,limit,dark);
        set(o,k,repaired);
        set(o,'on-'+k,on??ink(repaired));
        if(i===1)set(o,'primary-hover',lab(repaired,['calc(l + '+n(.06*dir)+')','a','b']));
        return coords;
      }
      o[t(i)]=repaired;
      set(o,k,ref(i));
      set(o,'on-'+k,ink(ref(i)));
      if(i===1)set(o,'primary-hover',lab(ref(i),['calc(l + '+n(.06*dir)+')','a','b']));
    }
    const primary=accent(0,1,'primary');
    accent(+angle,2,'secondary');
    const focus=(dark?.8:.44)+sign*.06;
    set(o,'focus',lab('oklab(from '+direction+' l a b/hypot(a,b))',
      [n(focus),'calc(a*'+n(.18*bs)+')','calc(b*'+n(.18*bs)+' - .18*(1 - alpha))']));
    for(const anchor of SEMANTIC_ANCHORS) {
      const key=dark?'dark':'light',v=anchor[key],alt=anchor[key+'Alt'];
      const delta=anchor.hcDeltaL*sign;
      const state=seed?.state(primary,v,alt,delta);
      if(state) set(o,anchor.name,state);
      else {
        const dist=v.map((x,i)=>'lab'[i]+' - '+n(x)).join(',');
        const hit='oklab(from '+(seed?o[sys('primary')]:ref(1))+' 0 0 0/max(0,sign(.14 - hypot('+dist+'))))';
        set(o,anchor.name,lab(hit,v.map((x,i)=>{
          const z=n(x+(i?0:delta));
          return alt[i]===x?z:'calc('+z+' + alpha*'+n(alt[i]-x)+')';
        })));
      }
    }
    return o;
  }
  const out=roles(scheme==='dark');
  if(scheme==='light-dark'){
    const other=roles(true);
    // For live seeds choose between the two intermediate colors
    // before clipping. Both branches have the same target.
    const prefix='color(from ',suffix=' var(--gamut--k93))';
    for(const k of Object.keys(out)) if(out[k]!==other[k]){
      const both=[out[k],other[k]];
      const common=!seed && both.every(x=>x.startsWith(prefix) && x.endsWith(suffix));
      const pair='light-dark('+(common?both.map(x=>x.slice(prefix.length,-suffix.length)):both).join(',')+')';
      out[k]=common?fit(pair):pair;
    }
  }
  base.removeAll();
  if(!seed){
    base.append({prop:'--gamut--k93',value:target+' clamp(0,r,1) clamp(0,g,1) clamp(0,b,1)'});
    base.append({prop:t(0),value:hue});
  } else {
    for(const k of ['primary','hue'])drop.add(sys(k));
  }
  set(out,'hue',direction);
  for(const [prop,value] of Object.entries(out))base.append({prop,value});
  if(seed){
    const bg=card.nodes.find(d=>d.prop===t(3));
    bg.remove();
    card.walkDecls(d=>{d.value=d.value.replaceAll(ref(3),bg.value)});
  }
  card.walkDecls(d=>{d.value=d.value.replace(/var\(--gamut--k\w+,0\)/g,high?'1':'0')});
}

export function fixedBundle(css, profiles, postcss, readPartCss, fit, pressSurfaces, paths, systemSeed) {
  const drop=new Set();
  if (typeof profiles !== 'object' || profiles === null || Array.isArray(profiles))
    throw TypeError('Expected a gamutant specialization map');
  const sheet = postcss.parse(css);
  for (const [part, values] of Object.entries(profiles)) {
    if(part==='system' && values) {
      fixedSystem(sheet,postcss.parse(readPartCss(part)),values,drop,systemSeed);
      continue;
    }
    if (values && (part==='palette-solve' && Object.hasOwn(values,'colors') ||
        part==='theme-solve' && Object.hasOwn(values,'fg'))) {
      const rows=solveRules(sheet,postcss.parse(readPartCss(part)),'.gamut-'+part);
      if(part==='palette-solve') bindPalette(rows,values,drop);
      else bindTheme(rows,values,paths,drop,postcss);
      continue;
    }
    if (['soft-proof','hct','palette-step'].includes(part) && values && Object.hasOwn(values,'fastInside')) {
      const {fastInside:enable,...profile}=values;
      const bound=Object.keys(profile).length>0;
      if (typeof enable!=='boolean' || bound && part!=='soft-proof')
        throw Error('Invalid gamutant specialization for '+part);
      if (bound) bindControls(sheet, part, profile, postcss, readPartCss, reachable, fit, pressSurfaces);
      if (enable && !profile.input) fastInside(sheet,part,postcss.parse(readPartCss(part)),postcss,bound);
      continue;
    }
    if (part==='fit-gradient') {
      bindGradient(sheet,postcss.parse(readPartCss(part)),values);
      continue;
    }
    if (bindControls(sheet, part, values, postcss, readPartCss, reachable, fit, pressSurfaces)) continue;
    if (part === 'spectral-31') {
      bindSpectrum(sheet, postcss.parse(readPartCss(part)), values);
      continue;
    }
    if (!['pipe','cvd-sim','daltonize','adapt','color-mix','color-layers','contrast-color'].includes(part))
      throw Error('Unknown gamutant specialization ' + part);
    const selector = '.gamut-' + part;
    const canonical = postcss.parse(readPartCss(part));
    const tokens = new Map(), extra = [];
    let base;
    const isFastIf = (rule) => rule.parent?.type === 'atrule' && rule.parent.name === 'supports' && /if\(style\(--a:\s*b\):\s*red\)\)$/.test(rule.parent.params.trim());
    const isNativeContrast = (rule) => part === 'contrast-color' && rule.parent?.type === 'atrule' && rule.parent.name === 'supports' && rule.parent.params.trim() === '(color:contrast-color(red))';
    const isBaseRule = (rule) => rule.parent.name === 'layer' || (part === 'contrast-color' && rule.parent?.type === 'atrule' && rule.parent.name === 'supports' && rule.parent.params.trim() === 'not (color:contrast-color(red))');
    canonical.walkRules(rule => {
      if (rule.selector === selector && isBaseRule(rule)) base = rule;
      else if (rule.selector === ':root') rule.walkDecls(d => tokens.set(d.prop, d.value));
      else if (isFastIf(rule) || isNativeContrast(rule)) return;
      else rule.walkDecls(d => extra.push([d.prop, d.value]));
    });
    const decls = base.nodes.map(d => [d.prop, d.value]);
    const next = new Map(specialize(part, values, decls, extra, tokens));
    const paintOnly = new Map();
    if (part === 'color-mix') {
      const liveBase = new Set(reachable([...next], []).map(([p]) => p));
      for (const [p, v] of [...next]) {
        if (!liveBase.has(p)) {
          paintOnly.set(p, v);
          next.delete(p);
        }
      }
    }
    let found = false;
    sheet.walkRules(selector, rule => {
      if (!isBaseRule(rule) || rule.toString() !== base.toString()) return;
      found = true;
      rule.walkDecls(d => {
        if (next.has(d.prop)) d.value = next.get(d.prop);
        else d.remove();
      });
      if (part === 'contrast-color' && rule.parent?.type === 'atrule' && rule.parent.name === 'supports') {
        const parent = rule.parent;
        parent.before(rule);
        if (!parent.nodes.length) parent.remove();
      }
    });
    if (!found) throw Error('Missing or modified gamutant rule ' + selector);
    if (paintOnly.size) {
      sheet.walkRules(selector + '.gamut-mix-paint', rule => {
        for (const [p, v] of paintOnly) rule.prepend({ prop: p, value: v });
      });
    }
    sheet.walkRules(rule => {
      if ((rule.selector === selector || (part === 'color-mix' && rule.selector === selector + ':not(.gamut-mix-paint)'))
          && (isFastIf(rule) || isNativeContrast(rule))) {
        const parent = rule.parent;
        rule.remove();
        if (!parent.nodes.length) parent.remove();
      }
    });
  }
  // A pooled register is live if any surviving rule still uses it.
  const used = new Set();
  sheet.walkDecls(d => {
    if(!drop.has(d.prop) || !['.gamut-theme-solve','.gamut-system'].includes(d.parent.selector)) used.add(d.prop);
    for (const m of d.value.matchAll(/--gamut-[\w-]+/g)) used.add(m[0]);
  });
  sheet.walkAtRules(a => {
    if (a.name==='property' && (a.params.startsWith('--gamut--') || drop.has(a.params)) && !used.has(a.params)) a.remove();
  });
  return sheet.toString();
}

export function boundedProducer(name,got) {
  const inputs=new Map(got.set);
  if (name==='--gamut-cvd-sim') return !!got.meta?.cvd;
  return name==='--gamut-hdr-tone' && got.meta?.target==='srgb' && got.meta.method==='aces' &&
    inputs.get('--gamut-headroom')==='1';
}
