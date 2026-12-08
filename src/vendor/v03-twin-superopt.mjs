
import { brotliCompressSync, constants as zlibConst } from 'node:zlib';
import { ENGINES_ALL, convert } from './v05-color-twin.mjs';
import { evalColorExpr, adversarialColors } from './v06-twin-eval.mjs';
import { optimizeMathInSheet } from './v04-math-ast-opt.mjs';

const BR11_OPTS = { params: { [zlibConst.BROTLI_PARAM_QUALITY]: 11 } };
const br11Size = (s) => brotliCompressSync(Buffer.from(s), BR11_OPTS).length;

const COLOR_FN_RE = /(?<![\w-])(color|oklab|oklch|lab|lch|color-mix)\(/g;
const RULE_CSE_RE = /(?<![\w-])(color|oklab|oklch|lab|lch|color-mix|calc|min|max|clamp|pow|hypot|sqrt)\(/g;
const CHAN_KW_RE = /(?<![\w-])(?:r|g|b|l|a|c|h|x|y|z|s|w|alpha)(?![\w-(])/;

function findClose(s, openIdx) {
  let d = 0;
  for (let i = openIdx; i < s.length; i++) {
    if (s[i] === '(') d++;
    else if (s[i] === ')') { d--; if (d === 0) return i; }
  }
  return -1;
}

function splitTopSpaces(s) {
  const out = [];
  let d = 0, st = -1;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '(') { if (st < 0) st = i; d++; }
    else if (c === ')') d--;
    else if (d === 0 && /\s/.test(c)) {
      if (st >= 0) { out.push(s.slice(st, i)); st = -1; }
    } else if (st < 0) st = i;
  }
  if (st >= 0) out.push(s.slice(st));
  return out;
}

function splitTopCommas(s) {
  const out = [];
  let d = 0, st = 0;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '(') d++;
    else if (s[i] === ')') d--;
    else if (d === 0 && s[i] === ',') { out.push(s.slice(st, i).trim()); st = i + 1; }
  }
  out.push(s.slice(st).trim());
  return out;
}

let cachedCorpus = null;
function getAdversarialCorpus() {
  if (cachedCorpus) return cachedCorpus;
  const base = [
    'color(srgb 0 0 0 / 1)',
    'color(srgb 1 1 1 / 1)',
    'color(srgb 1 0 0 / 1)',
    'color(srgb 0 1 0 / 1)',
    'color(srgb 0 0 1 / 1)',
    'color(srgb 1 1 0 / 1)',
    'color(srgb 0.5 0.5 0.5 / 1)',
    'color(srgb 0.001 0.0031308 0.04045 / 1)',
    'color(srgb 0.18 0.72 0.95 / 0.5)',
    'color(srgb 0.999 0.001 0.5 / 0)',
    'color(srgb-linear 0 0 0 / 1)',
    'color(srgb-linear 0.0005 0.003 0.01 / 1)',
    'color(srgb-linear 1.5 -0.2 0.8 / 1)',
    'color(srgb-linear -0.5 2.2 -0.1 / 0.7)',
    'color(srgb-linear 1e-12 1e-31 0.5 / 1)',
    'color(display-p3 1 0 0 / 1)',
    'color(display-p3 0 1 0 / 1)',
    'color(display-p3 0 0 1 / 1)',
    'color(rec2020 1 0 0 / 1)',
    'color(rec2020 0 1 0.2 / 1)',
    'color(rec2020 0.1 0 1 / 1)',
    'oklch(0.7 0.35 140 / 1)',
    'oklch(0.45 0.31 264 / 1)',
    'oklch(0.5 0 none / 1)',
    'oklab(0.6 0.25 -0.2 / 1)',
    'color(srgb none 0.5 0.2 / 1)',
    ...adversarialColors(18),
  ];
  cachedCorpus = base;
  return base;
}

const HOSTILE_NUMS = [-10, -0.5, -0.001, 0, 1e-12, 0.001, 0.25, 0.5, 0.999, 1, 1.5, 50, 100, 1000];
const NUMERIC_VAR_RE = /-(l|c|h|s|v|k|t|r|g|b|ratio|severity|amount|weight|step|tone|kelvin|duv|alpha|pct|scale|gain|exp|max|min|y|w|n|lc|sep|q|p|d)$/i;

function buildTestEnvs(freeVars, maxSamples = 28) {
  const corpus = getAdversarialCorpus();
  const envs = [];
  const n = Math.min(maxSamples, corpus.length);
  for (let i = 0; i < n; i++) {
    const vars = new Map();
    for (let k = 0; k < freeVars.length; k++) {
      const vn = freeVars[k];
      if (NUMERIC_VAR_RE.test(vn)) {
        vars.set(vn, String(HOSTILE_NUMS[(i + k * 5) % HOSTILE_NUMS.length]));
      } else {
        const idx = k === 0 ? i : (i % 2 === 0 ? (i + k * 7) % corpus.length : (corpus.length - 1 - i + k * 3) % corpus.length);
        vars.set(vn, corpus[idx]);
      }
    }
    envs.push({ vars });
  }
  if (freeVars.length >= 2) {
    const pairs = [
      ['color(srgb 0 0 0 / 1)', 'color(srgb 1 1 1 / 1)'],
      ['color(srgb 1 1 1 / 1)', 'color(srgb 0 0 0 / 1)'],
      ['color(display-p3 1 0 0 / 1)', 'color(rec2020 0 1 0 / 1)'],
      ['color(rec2020 0 1 0 / 1)', 'color(display-p3 1 0 0 / 1)'],
      ['color(srgb-linear -0.3 1.4 0.2 / 1)', 'color(srgb-linear 0.8 -0.1 1.2 / 1)'],
      ['color(srgb-linear 0.8 -0.1 1.2 / 1)', 'color(srgb-linear -0.3 1.4 0.2 / 1)'],
    ];
    for (const pair of pairs) {
      const vars = new Map();
      for (let k = 0; k < freeVars.length; k++) {
        const vn = freeVars[k];
        vars.set(vn, NUMERIC_VAR_RE.test(vn) ? String(HOSTILE_NUMS[k % HOSTILE_NUMS.length]) : pair[k % 2]);
      }
      envs.push({ vars });
    }
  }
  return envs;
}

export function verifyEquiv3Engine(origExpr, candExpr, { tol = 1e-5, maxSamples = 28 } = {}) {
  const freeVars = [...new Set([
    ...[...origExpr.matchAll(/var\(\s*(--[\w-]+)/g)].map((m) => m[1]),
    ...[...candExpr.matchAll(/var\(\s*(--[\w-]+)/g)].map((m) => m[1]),
  ])];
  const envs = buildTestEnvs(freeVars, maxSamples);
  let worstErr = 0;
  let witness = null;
  for (const eng of ENGINES_ALL) {
    for (const env of envs) {
      let r0, r1;
      try {
        r0 = evalColorExpr(eng, origExpr, env);
        r1 = evalColorExpr(eng, candExpr, env);
      } catch {
        return { ok: false, reason: 'eval-error', engine: eng, worstErr: Infinity, witness: null };
      }
      if (!r0?.rgba || !r1?.rgba) {
        return { ok: false, reason: 'null-result', engine: eng, worstErr: Infinity, witness: null };
      }
      const va = r0.space === r1.space ? r0.rgba : convert(eng, r0.space, 'srgb', r0.rgba);
      const vb = r0.space === r1.space ? r1.rgba : convert(eng, r1.space, 'srgb', r1.rgba);
      for (let ch = 0; ch < 4; ch++) {
        const a = va[ch] ?? 0, b = vb[ch] ?? 0;
        if (Number.isNaN(a) !== Number.isNaN(b)) {
          return { ok: false, reason: 'nan-mismatch', engine: eng, worstErr: Infinity, witness: Object.fromEntries(env.vars) };
        }
        if (Number.isNaN(a)) continue;
        const d = Math.abs(a - b);
        if (d > worstErr) { worstErr = d; witness = { engine: eng, env: Object.fromEntries(env.vars), err: d }; }
        if (d > tol) {
          return { ok: false, reason: 'tol-exceeded', engine: eng, worstErr: d, witness };
        }
      }
    }
  }
  return { ok: true, worstErr, witness };
}

const HW_INV24_DEN = 48.969349; // 1.055 * 10000^(1/2.4)
const HW_POW24_DIV = 63095.734; // 100^2.4

function parseRelColorHead(expr) {
  const s = expr.trim();
  const m = /^(color|oklab)\(\s*from\s+/i.exec(s);
  if (!m) return null;
  if (findClose(s, s.indexOf('(')) !== s.length - 1) return null;
  const fn = m[1].toLowerCase();
  const inner = s.slice(m[0].length, -1).trim();
  let slash = -1, d = 0;
  for (let i = 0; i < inner.length; i++) {
    if (inner[i] === '(') d++; else if (inner[i] === ')') d--;
    else if (d === 0 && inner[i] === '/') { slash = i; break; }
  }
  const head = (slash >= 0 ? inner.slice(0, slash) : inner).trim();
  const alpha = slash >= 0 ? inner.slice(slash + 1).trim() : null;
  const toks = splitTopSpaces(head);
  if (fn === 'color') {
    if (toks.length !== 5 || toks[1].startsWith('var(')) return null;
    return { fn, origin: toks[0], space: toks[1].toLowerCase(), channels: [toks[2], toks[3], toks[4]], alpha };
  }
  if (toks.length !== 4) return null;
  return { fn, origin: toks[0], space: 'oklab', channels: [toks[1], toks[2], toks[3]], alpha };
}

function unwrapCalcStr(s) {
  let c = s.trim();
  if (/^calc\(/i.test(c) && findClose(c, 4) === c.length - 1) c = c.slice(5, -1).trim();
  return c;
}

function matchPowChan(expr, expectExp) {
  const c = unwrapCalcStr(expr);
  if (!/^pow\(/i.test(c) || findClose(c, 3) !== c.length - 1) return null;
  const args = splitTopCommas(c.slice(4, -1));
  if (args.length !== 2) return null;
  const exp = args[1].replace(/\s+/g, '');
  if (!expectExp.includes(exp)) return null;
  return args[0];
}

export function synthesizeHardwareOps(css, { tol = 2e-5 } = {}) {
  const stats = { hwPowLowered: 0, twinChecks: 0, twinRejected: 0 };
  if (!css.includes('pow(')) return { css, stats };

  const rewriteVal = (val) => {
    if (!val.includes('pow(') || !val.includes('from ')) return val;
    let out = '', i = 0;
    while (i < val.length) {
      const hit = val.indexOf('color(from ', i);
      if (hit < 0) { out += val.slice(i); break; }
      const close = findClose(val, hit + 5);
      if (close < 0) { out += val.slice(i); break; }
      out += val.slice(i, hit);
      const seg = val.slice(hit, close + 1);
      const parsed = parseRelColorHead(seg);
      let replaced = null;
      if (parsed && (parsed.space === 'srgb-linear' || parsed.space === 'srgb') && !seg.includes('if(') && !seg.includes('style(')) {
        const aTail = parsed.alpha !== null ? `/${parsed.alpha}` : '';
        const b24 = parsed.channels.map((ch) => matchPowChan(ch, ['2.4']));
        if (b24.every(Boolean)) {
          const s1 = `color(from ${parsed.origin} srgb ${b24.map((b) => `calc(105.5*max(0,${b}) - .055)`).join(' ')}${aTail})`;
          const cand = parsed.space === 'srgb-linear'
            ? `color(from ${s1} srgb-linear calc(r/${HW_POW24_DIV}) calc(g/${HW_POW24_DIV}) calc(b/${HW_POW24_DIV}))`
            : `color(from color(from ${s1} srgb-linear calc(r/${HW_POW24_DIV}) calc(g/${HW_POW24_DIV}) calc(b/${HW_POW24_DIV})) srgb r g b)`;
          stats.twinChecks++;
          if (verifyEquiv3Engine(seg, cand, { tol }).ok) { replaced = cand; stats.hwPowLowered += 3; }
          else stats.twinRejected++;
        }
        if (!replaced && parsed.space === 'srgb') {
          const bInv = parsed.channels.map((ch) => matchPowChan(ch, ['1/2.4', '.41667', '0.41667']));
          if (bInv.every(Boolean)) {
            const s1 = `color(from ${parsed.origin} srgb-linear ${bInv.map((b) => `calc(10000*max(0,${b}))`).join(' ')}${aTail})`;
            const s2 = `color(from ${s1} xyz-d65 x y z)`;
            const cand = `color(from ${s2} srgb calc(sign(r)*(r + .055)/${HW_INV24_DEN}) calc(sign(g)*(g + .055)/${HW_INV24_DEN}) calc(sign(b)*(b + .055)/${HW_INV24_DEN}))`;
            stats.twinChecks++;
            if (verifyEquiv3Engine(seg, cand, { tol }).ok) { replaced = cand; stats.hwPowLowered += 3; }
            else stats.twinRejected++;
          }
        }
        if (!replaced) {
          const bCbrt = parsed.channels.map((ch) => matchPowChan(ch, ['1/3']));
          const active = bCbrt.map((b, idx) => (b ? idx : -1)).filter((idx) => idx >= 0);
          if (active.length === 1 && parsed.channels.every((ch, idx) => idx === active[0] || ch === '0' || ch === 'none')
            && (parsed.alpha === '1' || parsed.alpha === null)) {
            const idx = active[0], b = bCbrt[idx];
            const aBridge = `color(from ${parsed.origin} ${parsed.space} 0 0 0/calc(max(0,${b})))`;
            const xyz = `color(from ${aBridge} xyz-d65 calc(.9504559*alpha) alpha calc(1.089058*alpha)/1)`;
            const okA = `oklab(from ${xyz} 0 0 0/l)`;
            const outChA = [0, 1, 2].map((j) => (j === idx ? 'alpha' : parsed.channels[j])).join(' ');
            const candA = `color(from ${okA} ${parsed.space} ${outChA}/1)`;
            stats.twinChecks++;
            if (verifyEquiv3Engine(seg, candA, { tol }).ok) { replaced = candA; stats.hwPowLowered += 1; }
            else stats.twinRejected++;
          }
        }
        if (!replaced) {
          const bCube = parsed.channels.map((ch) => matchPowChan(ch, ['3']));
          const active = bCube.map((b, idx) => (b ? idx : -1)).filter((idx) => idx >= 0);
          if (active.length === 1 && parsed.channels.every((ch, idx) => idx === active[0] || ch === '0' || ch === 'none')
            && (parsed.alpha === '1' || parsed.alpha === null)) {
            const idx = active[0], b = bCube[idx];
            const ok = `oklab(from ${parsed.origin} ${b} 0 0/1)`;
            const outCh = [0, 1, 2].map((j) => (j === idx ? 'y' : parsed.channels[j])).join(' ');
            const cand = parsed.space === 'xyz-d65'
              ? `color(from ${ok} xyz-d65 ${outCh}/1)`
              : `color(from color(from ${ok} xyz-d65 0 0 0/y) ${parsed.space} ${[0, 1, 2].map((j) => (j === idx ? 'alpha' : parsed.channels[j])).join(' ')}/1)`;
            stats.twinChecks++;
            if (verifyEquiv3Engine(seg, cand, { tol }).ok) { replaced = cand; stats.hwPowLowered += 1; }
            else stats.twinRejected++;
          }
        }
      }
      out += replaced ?? seg;
      i = close + 1;
    }
    return out;
  };

  return { css: walkDeclValues(css, rewriteVal), stats };
}

export function pruneWithTwin(css, { tol = 1e-5 } = {}) {
  const stats = { clampsPruned: 0, twinChecks: 0, twinRejected: 0 };

  const rewriteVal = (val, { keepExact }) => {
    if (keepExact || !val.includes('clamp(') || !val.includes('from ')) return val;
    if (val.includes('if(') || val.includes('style(')) return val;
    if (!/^(?:color|oklab|oklch|lab|lch|color-mix)\(/.test(val.trim())) return val;
    if (/\b(?:srgb|srgb-linear|xyz-d65|xyz-d50|display-p3|oklab|oklch|lab|lch)\s+var\(/.test(val)) return val;
    if ((val.match(/\bfrom\s+/g) ?? []).length < 2) return val;
    const freeVars = [...new Set([...val.matchAll(/var\(\s*(--[\w-]+)/g)].map((m) => m[1]))];
    if (freeVars.length > 3 || freeVars.some((v) => NUMERIC_VAR_RE.test(v))) return val;

    let cur = val;
    for (let pass = 0; pass < 8; pass++) {
      let changed = false;
      let p = 0;
      while ((p = cur.indexOf('clamp(', p)) >= 0) {
        const prev = p > 0 ? cur[p - 1] : '';
        if (/[\w-]/.test(prev) || prev === '/') { p += 6; continue; }
        const before = cur.slice(Math.max(0, p - 6), p);
        if (/(?:sqrt|log|pow)\($/.test(before)) { p += 6; continue; }
        const close = findClose(cur, p + 5);
        if (close < 0) break;
        const orig = cur.slice(p, close + 1);
        const args = splitTopCommas(cur.slice(p + 6, close));
        if (args.length !== 3 || args[0] !== '0' || args[2] !== '1') { p += 6; continue; }
        const inner = args[1];
        if (/^var\([^()]+\)$/.test(inner)) { p += 6; continue; }
        if (/^[a-z]$/.test(inner)) {
          const clampCount = (cur.match(/\bclamp\(\s*0\s*,/g) ?? []).length;
          if (clampCount < 2) { p += 6; continue; }
        }
        const repl = /[+\-*/]/.test(inner) && !/^(?:min|max|clamp|calc|progress|hypot|sqrt|abs)\(/.test(inner)
          ? (prev === '(' || prev === ':' || prev === ' ' || prev === '/' ? `calc(${inner})` : `(${inner})`)
          : inner;
        if (repl.length >= orig.length) { p += 6; continue; }
        const cand = cur.slice(0, p) + repl + cur.slice(close + 1);
        stats.twinChecks++;
        const ver = verifyEquiv3Engine(cur, cand, { tol });
        if (ver.ok) {
          cur = cand;
          stats.clampsPruned++;
          changed = true;
          break;
        }
        stats.twinRejected++;
        p += 6;
      }
      if (!changed) break;
    }
    return cur;
  };

  return { css: walkDeclValues(css, rewriteVal), stats };
}

function hasFreeChannelKw(expr) {
  let s = expr;
  for (let iter = 0; iter < 8; iter++) {
    const m = /(?<![\w-])(?:color|oklab|oklch|lab|lch|hsl|hwb)\(\s*from\s+/i.exec(s);
    if (!m) break;
    const open = s.indexOf('(', m.index);
    const close = findClose(s, open);
    if (close < 0) break;
    s = s.slice(0, m.index) + '__REL__' + s.slice(close + 1);
  }
  return CHAN_KW_RE.test(s);
}

function splitDeclsBalanced(body) {
  const out = [];
  let i = 0;
  while (i < body.length) {
    let d = 0, end = i;
    for (; end < body.length; end++) {
      if (body[end] === '(') d++;
      else if (body[end] === ')') d--;
      else if (d === 0 && body[end] === ';') break;
    }
    const chunk = body.slice(i, end);
    const colon = chunk.indexOf(':');
    out.push(colon > 0
      ? { prop: chunk.slice(0, colon), name: chunk.slice(0, colon).trim(), val: chunk.slice(colon + 1), semi: end < body.length }
      : { raw: chunk, semi: end < body.length });
    if (end < body.length) i = end + 1; else break;
  }
  return out;
}

function occursInsideIf(val, sub) {
  let p = 0;
  while ((p = val.indexOf(sub, p)) >= 0) {
    let depth = 0;
    for (let k = p - 1; k >= 0; k--) {
      if (val[k] === ')') depth++;
      else if (val[k] === '(') {
        if (depth > 0) depth--;
        else if (k >= 2 && val.slice(k - 2, k) === 'if' && (k === 2 || !/[\w-]/.test(val[k - 3]))) {
          return true;
        }
      }
    }
    p += sub.length;
  }
  return false;
}

function cseFlatBlock(body, paramNames, minBytes, csePrefix, counterRef) {
  const decls = splitDeclsBalanced(body);
  if (decls.length < 2) return { body, hoisted: 0 };

  const definedBefore = [];
  const curDef = new Set(paramNames);
  for (const d of decls) {
    definedBefore.push(new Set(curDef));
    if (d.name && d.name.startsWith('--')) curDef.add(d.name);
  }
  const writeCounts = new Map();
  for (const d of decls) if (d.name && d.name.startsWith('--')) writeCounts.set(d.name, (writeCounts.get(d.name) ?? 0) + 1);

  const occ = new Map();
  for (let idx = 0; idx < decls.length; idx++) {
    const d = decls[idx];
    if (!d.val || !d.val.includes('(')) continue;
    let m;
    COLOR_FN_RE.lastIndex = 0;
    while ((m = COLOR_FN_RE.exec(d.val))) {
      const open = d.val.indexOf('(', m.index);
      const close = findClose(d.val, open);
      if (close < 0) continue;
      const sub = d.val.slice(m.index, close + 1);
      if (sub.length < minBytes) continue;
      if (sub.includes('if(') || sub.includes('style(')) continue;
      if (hasFreeChannelKw(sub)) continue;
      if (occursInsideIf(d.val, sub)) continue;
      if (!occ.has(sub)) occ.set(sub, []);
      occ.get(sub).push(idx);
    }
  }

  const cands = [...occ.entries()]
    .filter(([, idxs]) => idxs.length >= 2)
    .sort((a, b) => (b[1].length - 1) * b[0].length - (a[1].length - 1) * a[0].length);

  for (const [sub, idxs] of cands) {
    const firstIdx = Math.min(...idxs);
    const refs = [...sub.matchAll(/var\(\s*(--[\w-]+)/g)].map((m) => m[1]);
    const avail = definedBefore[firstIdx];
    const allSafe = refs.every((r) => {
      if ((writeCounts.get(r) ?? 0) > 1) return false;
      if (writeCounts.has(r) && !avail.has(r)) return false;
      return true;
    });
    if (!allSafe) continue;
    const varName = `${csePrefix}${counterRef.n++}`;
    const insertDecl = { prop: varName, name: varName, val: sub, semi: true };
    const nextDecls = [];
    for (let idx = 0; idx < decls.length; idx++) {
      if (idx === firstIdx) nextDecls.push(insertDecl);
      const d = decls[idx];
      if (d.val && d.val.includes(sub)) {
        nextDecls.push({ ...d, val: d.val.replaceAll(sub, `var(${varName})`) });
      } else {
        nextDecls.push(d);
      }
    }
    const rebuilt = nextDecls.map((d) => (d.raw !== undefined ? d.raw : `${d.prop}:${d.val}`) + (d.semi ? ';' : '')).join('');
    const more = cseFlatBlock(rebuilt, paramNames, minBytes, csePrefix, counterRef);
    return { body: more.body, hoisted: 1 + more.hoisted };
  }
  return { body, hoisted: 0 };
}

export function hoistBrotliGated(css, { minFnBytes = 60, minCrossFnBytes = 160, csePrefix = '--gamut---cse', helperPrefix = '--gamut--_h' } = {}) {
  const stats = { fnCseHoisted: 0, fnCseRejectedBrotli: 0, crossFnHelpers: 0, rawSaved: 0, br11Saved: 0 };
  if (!css.includes('@function')) return { css, stats };

  const baseRaw = css.length;
  const baseBr = br11Size(css);
  const counterRef = { n: 0 };

  let cur = css;
  const fnRe = /@function\s+(--[\w-]+)\s*\(/g;
  const spans = [];
  let m;
  while ((m = fnRe.exec(cur))) {
    const openParen = m.index + m[0].length - 1;
    const closeParen = findClose(cur, openParen);
    if (closeParen < 0) continue;
    const openBrace = cur.indexOf('{', closeParen + 1);
    if (openBrace < 0) continue;
    const closeBrace = findCloseBrace(cur, openBrace);
    if (closeBrace < 0) continue;
    const paramText = cur.slice(openParen + 1, closeParen);
    const params = [...paramText.matchAll(/(?:^|,)\s*(--[\w-]+)/g)].map((p) => p[1]);
    spans.push({ start: m.index, openBrace, closeBrace, params });
    fnRe.lastIndex = closeBrace + 1;
  }

  for (let sIdx = spans.length - 1; sIdx >= 0; sIdx--) {
    const sp = spans[sIdx];
    const fnBody = cur.slice(sp.openBrace + 1, sp.closeBrace);
    let nextBody = fnBody;
    let hoistedHere = 0;
    if (!fnBody.includes('{')) {
      const r = cseFlatBlock(fnBody, sp.params, minFnBytes, csePrefix, counterRef);
      nextBody = r.body;
      hoistedHere = r.hoisted;
    } else {
      let rebuilt = '', k = 0;
      while (k < fnBody.length) {
        const b = fnBody.indexOf('{', k);
        if (b < 0) { rebuilt += fnBody.slice(k); break; }
        const cb = findCloseBrace(fnBody, b);
        if (cb < 0) { rebuilt += fnBody.slice(k); break; }
        const inner = fnBody.slice(b + 1, cb);
        if (!inner.includes('{')) {
          const r = cseFlatBlock(inner, sp.params, minFnBytes, csePrefix, counterRef);
          rebuilt += fnBody.slice(k, b + 1) + r.body + '}';
          hoistedHere += r.hoisted;
        } else {
          rebuilt += fnBody.slice(k, cb + 1);
        }
        k = cb + 1;
      }
      nextBody = rebuilt;
    }
    if (hoistedHere === 0 || nextBody.length >= fnBody.length) continue;

    const candCss = cur.slice(0, sp.openBrace + 1) + nextBody + cur.slice(sp.closeBrace);
    const candBr = br11Size(candCss);
    const curBr = br11Size(cur);
    if (candCss.length < cur.length && candBr <= curBr) {
      cur = candCss;
      stats.fnCseHoisted += hoistedHere;
    } else {
      stats.fnCseRejectedBrotli += hoistedHere;
    }
  }

  for (let hIdx = 0; hIdx < 4; hIdx++) {
    const freq = new Map();
    COLOR_FN_RE.lastIndex = 0;
    let cm;
    while ((cm = COLOR_FN_RE.exec(cur))) {
      const open = cur.indexOf('(', cm.index);
      const close = findClose(cur, open);
      if (close < 0) continue;
      const sub = cur.slice(cm.index, close + 1);
      if (sub.length < minCrossFnBytes || sub.length > 900) continue;
      if (sub.includes('if(') || sub.includes('style(')) continue;
      if (hasFreeChannelKw(sub)) continue;
      const refs = [...sub.matchAll(/var\(\s*(--[\w-]+)/g)].map((r) => r[1]);
      if (refs.some((r) => r.startsWith('--gamut--'))) continue;
      freq.set(sub, (freq.get(sub) ?? 0) + 1);
    }
    const best = [...freq.entries()]
      .filter(([, c]) => c >= 3)
      .sort((a, b) => (b[1] - 1) * b[0].length - (a[1] - 1) * a[0].length)[0];
    if (!best) break;
    const [sub] = best;
    const hName = `${helperPrefix}${hIdx}`;
    const helperDef = `@function ${hName}() returns <color>{result:${sub}}\n`;
    const firstAt = cur.indexOf(sub);
    const fnStart = firstAt >= 0 ? cur.lastIndexOf('@function ', firstAt) : -1;
    const replaced = cur.replaceAll(sub, `${hName}()`);
    const candCss = fnStart >= 0
      ? replaced.slice(0, fnStart) + helperDef + replaced.slice(fnStart)
      : helperDef + replaced;
    const candBr = br11Size(candCss);
    const curBr = br11Size(cur);
    if (candCss.length < cur.length && candBr <= curBr) {
      cur = candCss;
      stats.crossFnHelpers++;
    } else {
      break;
    }
  }

  stats.rawSaved = baseRaw - cur.length;
  stats.br11Saved = baseBr - br11Size(cur);
  return { css: cur, stats };
}

function cseRuleFlatBlock(body, minBytes, csePrefix, counterRef) {
  const decls = splitDeclsBalanced(body);
  if (!decls.length) return { body, hoisted: 0 };
  const freq = new Map();
  for (const d of decls) {
    if (!d.val || !d.val.includes('(')) continue;
    let m;
    RULE_CSE_RE.lastIndex = 0;
    while ((m = RULE_CSE_RE.exec(d.val))) {
      const open = d.val.indexOf('(', m.index);
      const close = findClose(d.val, open);
      if (close < 0) continue;
      const sub = d.val.slice(m.index, close + 1);
      if (sub.length < minBytes || sub.length > 900) continue;
      if (sub.includes('if(') || sub.includes('style(') || sub.includes(';')) continue;
      if (occursInsideIf(d.val, sub)) continue;
      freq.set(sub, (freq.get(sub) ?? 0) + 1);
    }
  }
  const cands = [...freq.entries()]
    .filter(([, c]) => c >= 2)
    .sort((a, b) => (b[1] - 1) * b[0].length - (a[1] - 1) * a[0].length);
  for (const [sub] of cands) {
    const count = freq.get(sub);
    if ((count - 1) * sub.length - (count + 1) * 16 < 20) continue;
    const varName = `${csePrefix}${counterRef.n++}`;
    const insertDecl = `${varName}:${sub};`;
    let replaced = '';
    for (const d of decls) {
      if (d.raw !== undefined) replaced += d.raw + (d.semi ? ';' : '');
      else replaced += `${d.prop}:${d.val.replaceAll(sub, `var(${varName})`)}${d.semi ? ';' : ''}`;
    }
    const nextBody = insertDecl + replaced;
    const more = cseRuleFlatBlock(nextBody, minBytes, csePrefix, counterRef);
    return { body: more.body, hoisted: 1 + more.hoisted };
  }
  return { body, hoisted: 0 };
}

export function hoistRuleBrotliGated(css, { minRuleBytes = 65, csePrefix = '--gamut--tc', windowBytes = 24576 } = {}) {
  const stats = { ruleCseHoisted: 0, ruleCseRejectedBrotli: 0, rawSaved: 0, br11Saved: 0 };
  const baseRaw = css.length;
  const counterRef = { n: 0 };

  const spans = [];
  const collect = (src, offset) => {
    let i = 0;
    while (i < src.length) {
      if (src.startsWith('/*', i)) {
        const end = src.indexOf('*/', i + 2);
        i = end < 0 ? src.length : end + 2;
        continue;
      }
      if (src[i] === '@') {
        const semi = src.indexOf(';', i), brace = src.indexOf('{', i);
        if (brace < 0 || (semi >= 0 && semi < brace)) { i = semi < 0 ? src.length : semi + 1; continue; }
        const head = src.slice(i, brace).trim();
        const cb = findCloseBrace(src, brace);
        if (cb < 0) break;
        if (!/^@(?:property|keyframes|function)\b/i.test(head)) {
          collect(src.slice(brace + 1, cb), offset + brace + 1);
        }
        i = cb + 1;
        continue;
      }
      const brace = src.indexOf('{', i);
      if (brace < 0) break;
      const cb = findCloseBrace(src, brace);
      if (cb < 0) break;
      const body = src.slice(brace + 1, cb);
      if (body.includes('{')) {
        collect(body, offset + brace + 1);
      } else if (body.length >= minRuleBytes * 2) {
        spans.push({ open: offset + brace, close: offset + cb });
      }
      i = cb + 1;
    }
  };
  collect(css, 0);

  let cur = css;
  const halfWin = windowBytes >> 1;
  for (let sIdx = spans.length - 1; sIdx >= 0; sIdx--) {
    const sp = spans[sIdx];
    const body = cur.slice(sp.open + 1, sp.close);
    const r = cseRuleFlatBlock(body, minRuleBytes, csePrefix, counterRef);
    if (r.hoisted === 0 || r.body.length >= body.length) continue;

    const wStart = Math.max(0, sp.open - halfWin);
    const wEnd = Math.min(cur.length, sp.close + halfWin);
    const oldWin = cur.slice(wStart, wEnd);
    const newWin = cur.slice(wStart, sp.open + 1) + r.body + cur.slice(sp.close, wEnd);
    if (br11Size(newWin) <= br11Size(oldWin)) {
      cur = cur.slice(0, sp.open + 1) + r.body + cur.slice(sp.close);
      stats.ruleCseHoisted += r.hoisted;
    } else {
      stats.ruleCseRejectedBrotli += r.hoisted;
    }
  }

  if (cur !== css) {
    const b0 = br11Size(css), b1 = br11Size(cur);
    if (b1 > b0) {
      stats.ruleCseRejectedBrotli += stats.ruleCseHoisted;
      stats.ruleCseHoisted = 0;
      return { css, stats };
    }
    stats.rawSaved = baseRaw - cur.length;
    stats.br11Saved = b0 - b1;
  }
  return { css: cur, stats };
}

function findCloseBrace(s, openIdx) {
  let d = 0;
  for (let i = openIdx; i < s.length; i++) {
    if (s[i] === '{') d++;
    else if (s[i] === '}') { d--; if (d === 0) return i; }
  }
  return -1;
}

function walkDeclValues(css, fn) {
  const walk = (src) => {
    let res = '', i = 0;
    while (i < src.length) {
      if (src.startsWith('/*', i)) {
        const end = src.indexOf('*/', i + 2);
        const j = end < 0 ? src.length : end + 2;
        res += src.slice(i, j); i = j; continue;
      }
      if (src[i] === '@') {
        const semi = src.indexOf(';', i);
        const brace = src.indexOf('{', i);
        if (brace < 0 || (semi >= 0 && semi < brace)) {
          const j = semi < 0 ? src.length : semi + 1;
          res += src.slice(i, j); i = j; continue;
        }
        const head = src.slice(i, brace);
        const cb = findCloseBrace(src, brace);
        if (cb < 0) { res += src.slice(i); break; }
        const body = src.slice(brace + 1, cb);
        const trimHead = head.trim();
        if (/^@(?:property|keyframes)\b/i.test(trimHead)) {
          res += src.slice(i, cb + 1);
        } else if (/^@function\b/i.test(trimHead)) {
          const keepExact = trimHead.includes('color-extract');
          res += `${head}{${body.includes('{') ? walk(body) : mapDecls(body, keepExact)}}`;
        } else {
          res += `${head}{${walk(body)}}`;
        }
        i = cb + 1; continue;
      }
      const brace = src.indexOf('{', i);
      if (brace < 0) { res += src.slice(i); break; }
      const head = src.slice(i, brace);
      const cb = findCloseBrace(src, brace);
      if (cb < 0) { res += src.slice(i); break; }
      const body = src.slice(brace + 1, cb);
      if (body.includes('{')) {
        res += `${head}{${walk(body)}}`;
      } else {
        const keepExact = head.includes('color-extract');
        res += `${head}{${mapDecls(body, keepExact)}}`;
      }
      i = cb + 1;
    }
    return res;
  };
  const mapDecls = (body, keepExact) => {
    const decls = splitDeclsBalanced(body);
    return decls.map((d) => {
      if (d.raw !== undefined) return d.raw + (d.semi ? ';' : '');
      const nextVal = fn(d.val, { prop: d.name, keepExact });
      return `${d.prop}:${nextVal}${d.semi ? ';' : ''}`;
    }).join('');
  };
  return walk(css);
}

export function superoptimizeColors(css, {
  hardwareOps = true,
  semanticPrune = true,
  brotliCse = true,
  ruleCse = false,
  tol = 1e-5,
  hwTol = 2e-5,
  minFnBytes = 60,
  minCrossFnBytes = 160,
  minRuleBytes = 65,
} = {}) {
  let cur = css;
  const stats = {
    hwPowLowered: 0,
    clampsPruned: 0,
    fnCseHoisted: 0,
    fnCseRejectedBrotli: 0,
    crossFnHelpers: 0,
    ruleCseHoisted: 0,
    ruleCseRejectedBrotli: 0,
    twinChecks: 0,
    twinRejected: 0,
    rawDelta: 0,
  };
  const startLen = css.length;
  if (hardwareOps) {
    const r = synthesizeHardwareOps(cur, { tol: hwTol });
    cur = r.css;
    stats.hwPowLowered += r.stats.hwPowLowered;
    stats.twinChecks += r.stats.twinChecks;
    stats.twinRejected += r.stats.twinRejected;
  }
  if (semanticPrune) {
    const r = pruneWithTwin(cur, { tol });
    cur = r.css;
    stats.clampsPruned += r.stats.clampsPruned;
    stats.twinChecks += r.stats.twinChecks;
    stats.twinRejected += r.stats.twinRejected;
  }
  if (stats.hwPowLowered || stats.clampsPruned) {
    cur = optimizeMathInSheet(cur).css;
  }
  if (brotliCse) {
    const r = hoistBrotliGated(cur, { minFnBytes, minCrossFnBytes });
    cur = r.css;
    stats.fnCseHoisted += r.stats.fnCseHoisted;
    stats.fnCseRejectedBrotli += r.stats.fnCseRejectedBrotli;
    stats.crossFnHelpers += r.stats.crossFnHelpers;
  }
  if (ruleCse) {
    const r = hoistRuleBrotliGated(cur, { minRuleBytes });
    cur = r.css;
    stats.ruleCseHoisted += r.stats.ruleCseHoisted;
    stats.ruleCseRejectedBrotli += r.stats.ruleCseRejectedBrotli;
  }
  stats.rawDelta = cur.length - startLen;
  return { css: cur, stats };
}
