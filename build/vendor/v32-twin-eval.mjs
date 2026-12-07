// Full 3-engine CSS Color 4/5 + Values 4 expression & stylesheet-rule evaluator backed by engine-twin.mjs.
// Evaluates calc(), min/max/clamp/round/mod/rem/sign/abs/pow/sqrt/hypot/log/exp/sin/cos/tan/atan2/progress,
// all 15 color spaces, relative color syntax, color-mix(), var(), if(style(...)), and @property serialization
// across Chrome 158, WebKit 26.4, and Firefox 161 in pure Node (< 1 s for 10,000+ adversarial colors).
import {
  ENGINES_ALL,
  FLT_MAX,
  clampOutputSpace,
  convert,
  hopColor,
  mixColors,
  sanitize,
  serializeAlpha,
  serializeChannel,
} from './v31-color-twin.mjs';

const NAMED_COLORS = {
  black: [0, 0, 0, 1], white: [1, 1, 1, 1], red: [1, 0, 0, 1], lime: [0, 1, 0, 1], blue: [0, 0, 1, 1],
  yellow: [1, 1, 0, 1], cyan: [0, 1, 1, 1], aqua: [0, 1, 1, 1], magenta: [1, 0, 1, 1], fuchsia: [1, 0, 1, 1],
  gray: [128 / 255, 128 / 255, 128 / 255, 1], grey: [128 / 255, 128 / 255, 128 / 255, 1],
  silver: [192 / 255, 192 / 255, 192 / 255, 1], maroon: [128 / 255, 0, 0, 1], green: [0, 128 / 255, 0, 1],
  navy: [0, 0, 128 / 255, 1], olive: [128 / 255, 128 / 255, 0, 1], purple: [128 / 255, 0, 128 / 255, 1],
  teal: [0, 128 / 255, 128 / 255, 1], orange: [1, 165 / 255, 0, 1], rebeccapurple: [102 / 255, 51 / 255, 153 / 255, 1],
  wheat: [245 / 255, 222 / 255, 179 / 255, 1], tan: [210 / 255, 180 / 255, 140 / 255, 1],
  gold: [1, 215 / 255, 0, 1], sienna: [160 / 255, 82 / 255, 45 / 255, 1],
  transparent: [0, 0, 0, 0], canvas: [1, 1, 1, 1],
};

const CHANNEL_NAMES = {
  srgb: ['r', 'g', 'b'], 'srgb-linear': ['r', 'g', 'b'],
  'display-p3': ['r', 'g', 'b'], 'display-p3-linear': ['r', 'g', 'b'],
  'a98-rgb': ['r', 'g', 'b'], 'prophoto-rgb': ['r', 'g', 'b'], rec2020: ['r', 'g', 'b'],
  'xyz-d65': ['x', 'y', 'z'], 'xyz-d50': ['x', 'y', 'z'],
  lab: ['l', 'a', 'b'], lch: ['l', 'c', 'h'],
  oklab: ['l', 'a', 'b'], oklch: ['l', 'c', 'h'],
  hsl: ['h', 's', 'l'], hwb: ['h', 'w', 'b'],
};

const PCT_REF = {
  srgb: [1, 1, 1], 'srgb-linear': [1, 1, 1],
  'display-p3': [1, 1, 1], 'display-p3-linear': [1, 1, 1],
  'a98-rgb': [1, 1, 1], 'prophoto-rgb': [1, 1, 1], rec2020: [1, 1, 1],
  'xyz-d65': [1, 1, 1], 'xyz-d50': [1, 1, 1],
  lab: [100, 125, 125], lch: [100, 150, 360],
  oklab: [1, 0.4, 0.4], oklch: [1, 0.4, 360],
  hsl: [360, 100, 100], hwb: [360, 100, 100],
};

// --- Balanced top-level split helpers ---
function splitTop(str, sepChar = ',') {
  const parts = [];
  let depth = 0, start = 0;
  for (let i = 0; i < str.length; i++) {
    const c = str[i];
    if (c === '(') depth++;
    else if (c === ')') depth--;
    else if (depth === 0 && c === sepChar) {
      parts.push(str.slice(start, i).trim());
      start = i + 1;
    }
  }
  parts.push(str.slice(start).trim());
  return parts;
}

function splitWsTop(str) {
  const toks = [];
  let depth = 0, start = -1;
  for (let i = 0; i < str.length; i++) {
    const c = str[i];
    if (c === '(') { if (start < 0) start = i; depth++; }
    else if (c === ')') depth--;
    else if (depth === 0 && /\s/.test(c)) {
      if (start >= 0) { toks.push(str.slice(start, i)); start = -1; }
    } else if (start < 0) start = i;
  }
  if (start >= 0) toks.push(str.slice(start));
  return toks;
}

function splitSlashTop(str) {
  let depth = 0;
  for (let i = 0; i < str.length; i++) {
    const c = str[i];
    if (c === '(') depth++;
    else if (c === ')') depth--;
    else if (depth === 0 && c === '/') {
      return [str.slice(0, i).trim(), str.slice(i + 1).trim()];
    }
  }
  return [str.trim(), null];
}

// --- Substitute var(--name[, fallback]) using env.vars ---
export function resolveVars(expr, env, seen = new Set()) {
  if (!expr.includes('var(')) return expr;
  let out = '', i = 0;
  while (i < expr.length) {
    const idx = expr.indexOf('var(', i);
    if (idx < 0) { out += expr.slice(i); break; }
    out += expr.slice(i, idx);
    let d = 1, j = idx + 4;
    while (j < expr.length && d > 0) {
      if (expr[j] === '(') d++;
      else if (expr[j] === ')') d--;
      j++;
    }
    const inner = expr.slice(idx + 4, j - 1).trim();
    const parts = splitTop(inner, ',');
    const name = parts[0].trim();
    const fb = parts.length > 1 ? parts.slice(1).join(',').trim() : null;
    if (seen.has(name)) { out += '0'; i = j; continue; }
    const val = env.vars?.get(name);
    if (val !== undefined && val !== null && val !== '' && val !== 'initial') {
      const nextSeen = new Set(seen);
      nextSeen.add(name);
      out += typeof val === 'string' ? resolveVars(val, env, nextSeen) : String(val);
    } else if (fb !== null) {
      out += resolveVars(fb, env, seen);
    } else {
      out += 'initial';
    }
    i = j;
  }
  return out;
}

// --- CSS Values 4 math expression parser (AST cached by string) ---
const CALC_CACHE = new Map();

function tokenizeCalc(src) {
  const toks = [];
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (/\s/.test(ch)) { i++; continue; }
    const nm = src.slice(i).match(/^(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/i);
    if (nm) {
      const end = i + nm[0].length;
      let unit = '';
      if (src[end] === '%') { unit = '%'; i = end + 1; }
      else {
        const um = src.slice(end).match(/^(?:deg|rad|grad|turn)\b/i);
        if (um) { unit = um[0].toLowerCase(); i = end + um[0].length; }
        else i = end;
      }
      toks.push({ t: 'num', v: Number(nm[0]), u: unit });
      continue;
    }
    const id = src.slice(i).match(/^[a-zA-Z_][\w-]*/);
    if (id) { toks.push({ t: 'id', v: id[0].toLowerCase() }); i += id[0].length; continue; }
    if ('+-*/(),'.includes(ch)) { toks.push({ t: ch, v: ch }); i++; continue; }
    throw new SyntaxError(`twin-eval calc: unexpected '${ch}' at ${i} in "${src}"`);
  }
  return toks;
}

function parseCalcAst(src) {
  const hit = CALC_CACHE.get(src);
  if (hit) return hit;
  const toks = tokenizeCalc(src);
  let p = 0;
  const peek = () => toks[p];
  const eat = (t) => { const tk = toks[p++]; if (!tk || (t && tk.t !== t)) throw new SyntaxError(`twin-eval calc: expected ${t}, got ${tk?.v}`); return tk; };
  const parseAdd = () => {
    let l = parseMul();
    while (peek() && (peek().t === '+' || peek().t === '-')) l = { op: eat().t, a: l, b: parseMul() };
    return l;
  };
  const parseMul = () => {
    let l = parseUnary();
    while (peek() && (peek().t === '*' || peek().t === '/')) l = { op: eat().t, a: l, b: parseUnary() };
    return l;
  };
  const parseUnary = () => {
    if (peek()?.t === '-') { eat('-'); return { op: 'neg', a: parseUnary() }; }
    if (peek()?.t === '+') { eat('+'); return parseUnary(); }
    const tk = peek();
    if (!tk) throw new SyntaxError(`twin-eval calc: unexpected EOF in "${src}"`);
    if (tk.t === 'num') { eat(); return { op: 'num', v: tk.v, u: tk.u }; }
    if (tk.t === '(') { eat('('); const e = parseAdd(); eat(')'); return e; }
    if (tk.t === 'id') {
      const name = eat('id').v;
      if (peek()?.t === '(') {
        eat('(');
        let strat = null;
        if (name === 'round' && peek()?.t === 'id' && ['nearest', 'up', 'down', 'to-zero'].includes(peek().v) && toks[p + 1]?.t === ',') {
          strat = eat('id').v;
          eat(',');
        }
        const args = [];
        if (peek()?.t !== ')') {
          args.push(parseAdd());
          while (peek()?.t === ',') { eat(','); args.push(parseAdd()); }
        }
        eat(')');
        return { op: 'fn', name, strat, args };
      }
      return { op: 'id', name };
    }
    throw new SyntaxError(`twin-eval calc: unexpected token "${tk.v}" in "${src}"`);
  };
  const ast = parseAdd();
  if (CALC_CACHE.size < 4096) CALC_CACHE.set(src, ast);
  return ast;
}

function evalRound(strat, x, step = 1) {
  if (!Number.isFinite(x) || !Number.isFinite(step) || step === 0) return NaN;
  const s = Math.abs(step);
  const q = x / s;
  if (strat === 'up') return Math.ceil(q) * s;
  if (strat === 'down') return Math.floor(q) * s;
  if (strat === 'to-zero') return Math.trunc(q) * s;
  return Math.floor(q + 0.5) * s;
}

function toRad(v, u) {
  if (u === 'deg') return (v * Math.PI) / 180;
  if (u === 'grad') return (v * Math.PI) / 200;
  if (u === 'turn') return v * 2 * Math.PI;
  return v; // rad or unitless
}

function evalAstNode(eng, node, env, pctScale = 1) {
  const san = (x) => sanitize(eng, x);
  if (node.op === 'num') {
    if (node.u === '%') return { v: san((node.v / 100) * pctScale), u: '' };
    if (node.u === 'deg' || node.u === 'rad' || node.u === 'grad' || node.u === 'turn') return { v: san(node.v), u: node.u };
    return { v: san(node.v), u: '' };
  }
  if (node.op === 'id') {
    if (node.name === 'pi') return { v: san(Math.PI), u: '' };
    if (node.name === 'e') return { v: san(Math.E), u: '' };
    if (node.name === 'infinity') return { v: san(Infinity), u: '' };
    if (node.name === '-infinity') return { v: san(-Infinity), u: '' };
    if (node.name === 'nan') return { v: san(NaN), u: '' };
    if (node.name === 'none') return { v: null, u: '' };
    const ch = env.ch?.[node.name];
    if (ch !== undefined) return { v: ch === null ? 0 : san(ch), u: '' };
    throw new ReferenceError(`twin-eval: unknown identifier "${node.name}"`);
  }
  if (node.op === 'neg') {
    const a = evalAstNode(eng, node.a, env, pctScale);
    return { v: san(-a.v), u: a.u };
  }
  if (node.op === '+' || node.op === '-' || node.op === '*' || node.op === '/') {
    const la = evalAstNode(eng, node.a, env, pctScale);
    const rb = evalAstNode(eng, node.b, env, pctScale);
    let av = la.v, bv = rb.v, u = la.u || rb.u;
    if (node.op === '+' || node.op === '-') {
      if (la.u && rb.u && la.u !== rb.u) { av = toRad(av, la.u); bv = toRad(bv, rb.u); u = 'rad'; }
      return { v: san(node.op === '+' ? av + bv : av - bv), u };
    }
    if (node.op === '*') {
      return { v: san(av * bv), u: la.u || rb.u };
    }
    // division: angle / angle -> dimensionless number (e.g. atan2(y, x) / 1rad or / 1deg)
    if (la.u && rb.u) {
      return { v: san(toRad(av, la.u) / toRad(bv, rb.u)), u: '' };
    }
    return { v: san(av / bv), u: la.u };
  }
  if (node.op === 'fn') {
    const { name, strat, args } = node;
    if (name === 'calc') return evalAstNode(eng, args[0], env, pctScale);
    const ev = args.map((a) => evalAstNode(eng, a, env, pctScale));
    const vs = ev.map((x) => x.v);
    const anyNaN = vs.some(Number.isNaN);
    switch (name) {
      case 'min': return { v: san(anyNaN ? NaN : Math.min(...vs)), u: ev[0]?.u ?? '' };
      case 'max': return { v: san(anyNaN ? NaN : Math.max(...vs)), u: ev[0]?.u ?? '' };
      case 'clamp': {
        if (anyNaN) return { v: san(NaN), u: ev[1]?.u ?? '' };
        return { v: san(Math.max(vs[0], Math.min(vs[1], vs[2]))), u: ev[1]?.u ?? '' };
      }
      case 'abs': return { v: san(Math.abs(vs[0])), u: ev[0].u };
      case 'sign': return { v: san(Number.isNaN(vs[0]) ? NaN : Math.sign(vs[0])), u: '' };
      case 'round': return { v: san(evalRound(strat ?? 'nearest', vs[0], vs[1] ?? 1)), u: ev[0].u };
      case 'mod': {
        const [a, b] = vs;
        if (anyNaN || b === 0 || !Number.isFinite(a)) return { v: san(NaN), u: ev[0].u };
        return { v: san(((a % b) + b) % b), u: ev[0].u };
      }
      case 'rem': return { v: san(vs[0] % vs[1]), u: ev[0].u };
      case 'pow': return { v: san(vs[0] ** vs[1]), u: '' };
      case 'sqrt': return { v: san(Math.sqrt(vs[0])), u: '' };
      case 'hypot': return { v: san(anyNaN ? NaN : Math.hypot(...vs)), u: ev[0]?.u ?? '' };
      case 'log': return { v: san(vs.length === 2 ? Math.log(vs[0]) / Math.log(vs[1]) : Math.log(vs[0])), u: '' };
      case 'exp': return { v: san(Math.exp(vs[0])), u: '' };
      case 'sin': return { v: san(Math.sin(toRad(vs[0], ev[0].u))), u: '' };
      case 'cos': return { v: san(Math.cos(toRad(vs[0], ev[0].u))), u: '' };
      case 'tan': return { v: san(Math.tan(toRad(vs[0], ev[0].u))), u: '' };
      case 'asin': return { v: san((Math.asin(vs[0]) * 180) / Math.PI), u: 'deg' };
      case 'acos': return { v: san((Math.acos(vs[0]) * 180) / Math.PI), u: 'deg' };
      case 'atan': return { v: san((Math.atan(vs[0]) * 180) / Math.PI), u: 'deg' };
      case 'atan2': return { v: san((Math.atan2(vs[0], vs[1]) * 180) / Math.PI), u: 'deg' };
      case 'progress': {
        const [x, lo, hi] = vs;
        if (anyNaN) return { v: san(NaN), u: '' };
        if (hi === lo) return { v: san(x >= lo ? 1 : 0), u: '' };
        return { v: san(Math.max(0, Math.min(1, (x - lo) / (hi - lo)))), u: '' };
      }
      default: throw new Error(`twin-eval: unsupported math fn "${name}"`);
    }
  }
  throw new Error(`twin-eval: unknown AST op "${node.op}"`);
}

export function evalCalcExpr(eng, expr, env = {}, pctScale = 1) {
  const s = resolveVars(String(expr), env).trim();
  if (s === 'none') return null;
  const ast = parseCalcAst(s);
  const res = evalAstNode(eng, ast, env, pctScale);
  return res.u === 'deg' ? res.v : res.u === 'rad' ? (res.v * 180) / Math.PI : res.v;
}

// --- Color parsing & evaluation ---
function parseHex(hex) {
  const h = hex.slice(1);
  if (h.length === 3 || h.length === 4) {
    const r = parseInt(h[0] + h[0], 16) / 255;
    const g = parseInt(h[1] + h[1], 16) / 255;
    const b = parseInt(h[2] + h[2], 16) / 255;
    const a = h.length === 4 ? parseInt(h[3] + h[3], 16) / 255 : 1;
    return { space: 'srgb', rgba: [r, g, b, a] };
  }
  if (h.length === 6 || h.length === 8) {
    const r = parseInt(h.slice(0, 2), 16) / 255;
    const g = parseInt(h.slice(2, 4), 16) / 255;
    const b = parseInt(h.slice(4, 6), 16) / 255;
    const a = h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1;
    return { space: 'srgb', rgba: [r, g, b, a] };
  }
  throw new SyntaxError(`twin-eval: bad hex "${hex}"`);
}

function evalChannelToken(eng, tok, env, space, idx) {
  const t = tok.trim();
  if (t === 'none') return null;
  const pctScale = idx === 3 ? 1 : (PCT_REF[space]?.[idx] ?? 1);
  return evalCalcExpr(eng, t, env, pctScale);
}

function evalIfStyle(eng, inner, env) {
  // Chrome 158 supports if(style(--p: val): out; ...; else: out)
  const branches = splitTop(inner, ';');
  for (const br of branches) {
    if (!br) continue;
    let depth = 0, colon = -1;
    for (let i = 0; i < br.length; i++) {
      if (br[i] === '(') depth++;
      else if (br[i] === ')') depth--;
      else if (depth === 0 && br[i] === ':') { colon = i; break; }
    }
    if (colon < 0) continue;
    const cond = br.slice(0, colon).trim();
    const val = br.slice(colon + 1).trim();
    if (cond === 'else') return val;
    const sm = cond.match(/^style\(\s*(--[\w-]+)\s*(?::\s*(.+))?\)$/);
    if (sm) {
      const prop = sm[1], want = sm[2]?.trim();
      const got = env.vars?.get(prop);
      if (want === undefined) {
        if (got !== undefined && got !== '' && got !== 'initial') return val;
      } else {
        const gotC = tryEvalColor(eng, got, env);
        const wantC = tryEvalColor(eng, want, env);
        if (gotC && wantC) {
          if (gotC.space === wantC.space && gotC.rgba.every((x, i) => Math.abs((x ?? 0) - (wantC.rgba[i] ?? 0)) < 1e-5)) return val;
        } else if (String(got).trim() === resolveVars(want, env).trim()) {
          return val;
        }
      }
    }
  }
  return 'transparent';
}

function tryEvalColor(eng, expr, env) {
  if (!expr || typeof expr !== 'string') return null;
  try { return evalColorExpr(eng, expr, env); } catch { return null; }
}

export function evalColorExpr(eng, rawExpr, env = {}) {
  const s = resolveVars(String(rawExpr), env).trim();
  const low = s.toLowerCase();
  if (NAMED_COLORS[low]) return { space: 'srgb', rgba: [...NAMED_COLORS[low]] };
  if (s.startsWith('#')) return parseHex(s);

  const fm = s.match(/^([a-z-]+)\(([\s\S]*)\)$/i);
  if (!fm) throw new SyntaxError(`twin-eval: cannot parse color "${s}"`);
  const fn = fm[1].toLowerCase();
  const inner = fm[2].trim();

  if (fn === 'if') {
    return evalColorExpr(eng, evalIfStyle(eng, inner, env), env);
  }

  if (fn === 'color-mix') {
    const args = splitTop(inner, ',');
    if (args.length !== 2 && args.length !== 3) throw new SyntaxError(`twin-eval: bad color-mix "${s}"`);
    let space = 'oklab', hueMode = 'shorter', arg1 = args[0], arg2 = args[1];
    if (args.length === 3) {
      const specToks = splitWsTop(args[0]);
      // "in <space> [shorter|longer|increasing|decreasing hue]"
      space = specToks[1].toLowerCase();
      hueMode = specToks.length >= 4 ? specToks[2].toLowerCase() : 'shorter';
      arg1 = args[1]; arg2 = args[2];
    }
    const parseArg = (arg) => {
      const ts = splitWsTop(arg);
      if (ts.length === 1) return [evalColorExpr(eng, ts[0], env), null];
      // percentage can be before or after color
      if (ts[0].endsWith('%') || /^calc\(.*%\)$/.test(ts[0])) {
        const p = evalCalcExpr(eng, ts[0], env, 1);
        return [evalColorExpr(eng, ts.slice(1).join(' '), env), p];
      }
      const last = ts[ts.length - 1];
      if (last.endsWith('%') || /^calc\(.*%\)$/.test(last)) {
        const p = evalCalcExpr(eng, last, env, 1);
        return [evalColorExpr(eng, ts.slice(0, -1).join(' '), env), p];
      }
      return [evalColorExpr(eng, arg, env), null];
    };
    const [c1, p1] = parseArg(arg1);
    const [c2, p2] = parseArg(arg2);
    return mixColors(eng, space, c1, c2, p1, p2, hueMode);
  }

  // Relative color syntax: <fn>(from <origin> [space] c0 c1 c2 [/ alpha])
  const [head, alphaTok] = splitSlashTop(inner);
  const toks = splitWsTop(head);
  const isRel = toks[0]?.toLowerCase() === 'from';

  if (isRel) {
    const origin = evalColorExpr(eng, toks[1], env);
    let space, chToks;
    if (fn === 'color') {
      space = toks[2].toLowerCase();
      chToks = toks.slice(3);
    } else if (fn === 'rgb' || fn === 'rgba') {
      space = 'srgb';
      chToks = toks.slice(2);
    } else {
      space = fn === 'hsla' ? 'hsl' : fn;
      chToks = toks.slice(2);
    }
    if (chToks.length !== 3) throw new SyntaxError(`twin-eval: expected 3 channels in "${s}"`);
    const conv = convert(eng, origin.space, space, origin.rgba);
    const names = CHANNEL_NAMES[space];
    const chEnv = { ...env, ch: { [names[0]]: conv[0], [names[1]]: conv[1], [names[2]]: conv[2], alpha: conv[3] } };
    const out = [
      evalChannelToken(eng, chToks[0], chEnv, space, 0),
      evalChannelToken(eng, chToks[1], chEnv, space, 1),
      evalChannelToken(eng, chToks[2], chEnv, space, 2),
      alphaTok !== null ? evalChannelToken(eng, alphaTok, chEnv, space, 3) : conv[3],
    ];
    return { space, rgba: clampOutputSpace(eng, space, out) };
  }

  // Absolute color functions
  if (fn === 'color') {
    const space = toks[0].toLowerCase();
    const chToks = toks.slice(1);
    const out = [
      evalChannelToken(eng, chToks[0], env, space, 0),
      evalChannelToken(eng, chToks[1], env, space, 1),
      evalChannelToken(eng, chToks[2], env, space, 2),
      alphaTok !== null ? evalChannelToken(eng, alphaTok, env, space, 3) : 1,
    ];
    return { space, rgba: clampOutputSpace(eng, space, out) };
  }

  if (fn === 'rgb' || fn === 'rgba') {
    const rawToks = inner.includes(',') ? splitTop(inner, ',') : [...toks, ...(alphaTok !== null ? [alphaTok] : [])];
    const isPct = rawToks[0].trim().endsWith('%');
    const c = [0, 1, 2].map((i) => {
      const t = rawToks[i].trim();
      if (t === 'none') return null;
      return isPct ? evalCalcExpr(eng, t, env, 1) : evalCalcExpr(eng, t, env, 255) / 255;
    });
    const a = rawToks[3] !== undefined ? evalChannelToken(eng, rawToks[3], env, 'srgb', 3) : 1;
    return { space: 'srgb', rgba: [c[0], c[1], c[2], a] };
  }

  if (fn === 'oklab' || fn === 'oklch' || fn === 'lab' || fn === 'lch' || fn === 'hsl' || fn === 'hsla' || fn === 'hwb') {
    const space = fn === 'hsla' ? 'hsl' : fn;
    const rawToks = inner.includes(',') ? splitTop(inner, ',') : [...toks, ...(alphaTok !== null ? [alphaTok] : [])];
    const out = [
      evalChannelToken(eng, rawToks[0], env, space, 0),
      evalChannelToken(eng, rawToks[1], env, space, 1),
      evalChannelToken(eng, rawToks[2], env, space, 2),
      rawToks[3] !== undefined ? evalChannelToken(eng, rawToks[3], env, space, 3) : 1,
    ];
    return { space, rgba: clampOutputSpace(eng, space, out) };
  }

  throw new SyntaxError(`twin-eval: unsupported color fn "${fn}" in "${s}"`);
}

// --- Format color back to CSS string after @property <color> hop serialization ---
export function formatColor(space, rgba) {
  const fmt = (v) => (v === null ? 'none' : Number.isNaN(v) ? 'calc(NaN)' : !Number.isFinite(v) ? (v > 0 ? 'calc(infinity)' : 'calc(-infinity)') : String(v));
  const aStr = rgba[3] === null ? ' / none' : rgba[3] === 1 ? '' : ` / ${fmt(rgba[3])}`;
  if (space === 'oklab' || space === 'oklch' || space === 'lab' || space === 'lch' || space === 'hsl' || space === 'hwb') {
    return `${space}(${fmt(rgba[0])} ${fmt(rgba[1])} ${fmt(rgba[2])}${aStr})`;
  }
  return `color(${space} ${fmt(rgba[0])} ${fmt(rgba[1])} ${fmt(rgba[2])}${aStr})`;
}

// CSS Values 4 <integer> rounding from a calc() result:
// Firefox Stylo (components/style/values/computed/number.rs:485,582) evaluates `(clamped + 0.5).floor() as i32`
// in f32, shifting odd integers >= 2^23 (+8388609 -> 8388610, -8388609 -> -8388608).
// Chrome and WebKit round half toward +Infinity in f64 clamped to i32.
export function roundCssInteger(eng, n) {
  if (!Number.isFinite(n)) return n > 0 ? 2147483647 : n < 0 ? -2147483648 : 0;
  if (eng === 'Firefox') {
    return Math.max(-2147483648, Math.min(2147483647, Math.floor(Math.fround(Math.fround(n) + 0.5))));
  }
  return Math.max(-2147483648, Math.min(2147483647, Math.floor(n + 0.5)));
}

// --- Evaluate a CSS declaration block with @property typed registrations ---
// regs: Map<propName, { syntax: '<color>'|'<number>'|'<integer>'|'*', initial }>
// decls: Array<[propName, exprString]>
export function evalDeclBlock(eng, decls, regs, inputs = {}, outProp = '--gamut-out') {
  const vars = new Map();
  for (const [k, r] of regs) vars.set(k, r.initial);
  for (const [k, v] of Object.entries(inputs)) vars.set(k, v);

  // Build declaration map (last declaration wins)
  const declMap = new Map();
  for (const [k, v] of decls) {
    if (!(k in inputs)) declMap.set(k, v);
  }
  // Topological evaluation (memoized recursive evaluation with cycle protection)
  const resolved = new Map();
  const visiting = new Set();
  const getVal = (prop) => {
    if (resolved.has(prop)) return resolved.get(prop);
    if (!declMap.has(prop)) return vars.get(prop);
    if (visiting.has(prop)) return regs.get(prop)?.initial ?? 'initial';
    visiting.add(prop);
    const expr = declMap.get(prop);
    const reg = regs.get(prop);
    // Ensure all referenced vars are resolved first
    const varRefs = [...expr.matchAll(/var\(\s*(--[\w-]+)/g)].map((m) => m[1]);
    for (const ref of varRefs) {
      if (declMap.has(ref) && !resolved.has(ref)) getVal(ref);
    }
    const env = { vars };
    let val;
    if (!reg || reg.syntax === '*') {
      // Unregistered: lexical substitution (preserve raw text with resolved registered vars)
      val = resolveVars(expr, env);
    } else if (reg.syntax === '<color>') {
      try {
        const c = evalColorExpr(eng, expr, env);
        const ser = hopColor(eng, c.space, c.rgba);
        val = formatColor(c.space, ser);
      } catch {
        val = reg.initial;
      }
    } else if (reg.syntax === '<number>' || reg.syntax === '<integer>') {
      try {
        const n = evalCalcExpr(eng, expr, env);
        const s = reg.syntax === '<integer>' ? roundCssInteger(eng, n) : serializeChannel(eng, n);
        val = String(Number.isNaN(s) ? 0 : s);
      } catch {
        val = reg.initial;
      }
    } else {
      val = resolveVars(expr, env);
    }
    visiting.delete(prop);
    vars.set(prop, val);
    resolved.set(prop, val);
    return val;
  };

  const outRaw = getVal(outProp);
  const regOut = regs.get(outProp);
  if (!regOut || regOut.syntax === '<color>') {
    return evalColorExpr(eng, outRaw, { vars });
  }
  return evalCalcExpr(eng, outRaw, { vars });
}

// --- Adversarial 3-engine color test corpus ---
export function adversarialColors(randomCount = 200, seed = 20261205) {
  let state = seed >>> 0;
  const rnd = () => ((state = (state * 1664525 + 1013904223) >>> 0) / 4294967296);
  const list = [
    // Cube corners & primaries
    'rgb(0 0 0)', 'rgb(255 255 255)', 'rgb(255 0 0)', 'rgb(0 255 0)', 'rgb(0 0 255)',
    'rgb(255 255 0)', 'rgb(0 255 255)', 'rgb(255 0 255)', 'rgb(128 128 128)',
    // Near-black toes & sub-toe tiny channels
    'color(srgb 0.0005 0 0)', 'color(srgb 0.0031308 0.04045 0.01)',
    'color(srgb 1e-12 0 0)', 'color(srgb 1e-31 0 0)', 'color(srgb 0.999999 0.999999 0.999999)',
    'color(srgb-linear 0.87928617 0.5 0.002)', // Chrome skcms peak error
    // Out-of-gamut P3, Rec. 2020, ProPhoto, negative channels
    'color(display-p3 1 0 0)', 'color(display-p3 0 1 0)', 'color(display-p3 0 0 1)',
    'color(rec2020 1 0 0)', 'color(rec2020 0 1 0)', 'color(rec2020 0 0 1)',
    'color(a98-rgb 0.5 0.5 0.5)', 'color(prophoto-rgb 0.01 0.5 0.9)',
    'color(srgb-linear -0.1 0.5 1.2)',
    // Near-blue sRGB dip & powerless chroma boundaries
    'oklch(0.45 0.313 264.052)', 'oklch(0.5 0.015 120)', 'oklch(0.5 0.025 120)',
    'oklch(0.65 0.2 none)', 'lch(50 200 none)', 'hsl(none 80% 50%)',
    // Translucent / transparent
    'rgb(255 0 0 / 0)', 'rgb(255 0 0 / 0.5)', 'rgb(255 0 0 / 0.632812)',
  ];
  for (let i = 0; i < randomCount; i++) {
    const mode = i % 4;
    if (mode === 0) {
      list.push(`rgb(${Math.floor(rnd() * 256)} ${Math.floor(rnd() * 256)} ${Math.floor(rnd() * 256)})`);
    } else if (mode === 1) {
      list.push(`oklch(${(rnd()).toFixed(5)} ${(rnd() * 0.4).toFixed(5)} ${(rnd() * 360).toFixed(3)})`);
    } else if (mode === 2) {
      list.push(`color(display-p3 ${rnd().toFixed(5)} ${rnd().toFixed(5)} ${rnd().toFixed(5)})`);
    } else {
      list.push(`color(rec2020 ${rnd().toFixed(5)} ${rnd().toFixed(5)} ${rnd().toFixed(5)})`);
    }
  }
  return list;
}

// --- Differential 3-engine equivalence checker for two CSS color expressions ---
export function compareCssAll3(exprA, exprB, { inputs = adversarialColors(200), inProp = '--in', outSpace = 'srgb', rawChannels = false } = {}) {
  const report = {};
  for (const eng of ENGINES_ALL) {
    let maxErr255 = 0, worstInput = null, worstA = null, worstB = null, nanCount = 0;
    for (const col of inputs) {
      const env = { vars: new Map([[inProp, col]]) };
      const a = evalColorExpr(eng, exprA, env);
      const b = evalColorExpr(eng, exprB, env);
      const ca = rawChannels ? a.rgba : convert(eng, a.space, outSpace, a.rgba);
      const cb = rawChannels ? b.rgba : convert(eng, b.space, outSpace, b.rgba);
      if (ca.some(Number.isNaN) || cb.some(Number.isNaN)) { nanCount++; continue; }
      const d = Math.max(
        Math.abs((ca[0] ?? 0) - (cb[0] ?? 0)),
        Math.abs((ca[1] ?? 0) - (cb[1] ?? 0)),
        Math.abs((ca[2] ?? 0) - (cb[2] ?? 0)),
        Math.abs((ca[3] ?? 1) - (cb[3] ?? 1)),
      ) * 255;
      if (d > maxErr255) { maxErr255 = d; worstInput = col; worstA = ca; worstB = cb; }
    }
    report[eng] = { maxErr255, worstInput, worstA, worstB, nanCount };
  }
  return report;
}
