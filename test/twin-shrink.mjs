#!/usr/bin/env node
// Automated 3-engine CSS guard, clamp & precision shrinker + differential fuzzer
// powered by test/ref/engine-twin.mjs + test/ref/twin-eval.mjs (Chrome 158, WebKit 26.4, Firefox 161).
//
// Usage:
//   node test/twin-shrink.mjs --self-test
//   node test/twin-shrink.mjs --audit-guards <part.css> [--out=--prop] [--n=150] [--tol=0.05]
//   node test/twin-shrink.mjs --audit-digits <part.css> [--out=--prop] [--n=150] [--tol=0.05]
//   node test/twin-shrink.mjs --fuzz <part.css> [--out=--prop] [--n=1000]
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { ENGINES_ALL, convert } from './ref/engine-twin.mjs';
import { evalDeclBlock, adversarialColors } from './ref/twin-eval.mjs';

// --- Lightweight CSS parser for @property + base class declarations ---
export function parsePartCss(cssText) {
  const clean = cssText.replace(/\/\*[\s\S]*?\*\//g, '');
  const regs = new Map();
  // Extract @property --name { ... }
  const propRe = /@property\s+(--[\w-]+)\s*\{([^}]*)\}/g;
  for (const m of clean.matchAll(propRe)) {
    const name = m[1];
    const body = m[2];
    const synM = body.match(/syntax\s*:\s*['"]([^'"]+)['"]/);
    const iniM = body.match(/initial-value\s*:\s*([^;]+)/);
    regs.set(name, {
      syntax: synM ? synM[1].trim() : '*',
      initial: iniM ? iniM[1].trim() : 'initial',
    });
  }

  // Walk blocks, unwrapping @layer { ... } and skipping @supports/@media/@container/@keyframes/@function
  const decls = [];
  const walk = (src) => {
    let i = 0;
    while (i < src.length) {
      while (i < src.length && /\s/.test(src[i])) i++;
      if (i >= src.length) break;
      const start = i;
      let depth = 0, brace = -1, semi = -1;
      for (let j = i; j < src.length; j++) {
        const ch = src[j];
        if (ch === '(') depth++;
        else if (ch === ')') depth--;
        else if (depth === 0 && ch === '{') { brace = j; break; }
        else if (depth === 0 && ch === ';') { semi = j; break; }
      }
      if (semi !== -1 && (brace === -1 || semi < brace)) {
        i = semi + 1;
        continue;
      }
      if (brace === -1) break;
      // Find matching closing brace
      let bDepth = 1, k = brace + 1;
      for (; k < src.length && bDepth > 0; k++) {
        if (src[k] === '{') bDepth++;
        else if (src[k] === '}') bDepth--;
      }
      const header = src.slice(start, brace).trim();
      const body = src.slice(brace + 1, k - 1);
      i = k;

      if (header.startsWith('@layer')) {
        walk(body);
      } else if (header.startsWith('@')) {
        // Skip @property, @supports, @media, @container, @keyframes, @function
        continue;
      } else if (header.includes('>') || header.includes(':')) {
        // Skip child readout rules and pseudo-states; keep base class rules
        continue;
      } else {
        // Parse custom property declarations inside rule body (ignore nested @container)
        parseDecls(body, decls);
      }
    }
  };
  walk(clean);
  return { regs, decls };
}

function parseDecls(body, out) {
  let i = 0;
  while (i < body.length) {
    while (i < body.length && /[\s;]/.test(body[i])) i++;
    if (i >= body.length) break;
    if (body[i] === '@') {
      // Skip nested at-rule
      let depth = 0;
      while (i < body.length) {
        if (body[i] === '{') depth++;
        else if (body[i] === '}') { depth--; if (depth === 0) { i++; break; } }
        else if (body[i] === ';' && depth === 0) { i++; break; }
        i++;
      }
      continue;
    }
    const colon = body.indexOf(':', i);
    if (colon === -1) break;
    const prop = body.slice(i, colon).trim();
    let j = colon + 1, depth = 0;
    for (; j < body.length; j++) {
      const ch = body[j];
      if (ch === '(') depth++;
      else if (ch === ')') depth--;
      else if (depth === 0 && ch === ';') break;
    }
    const val = body.slice(colon + 1, j).trim();
    i = j + 1;
    if (prop.startsWith('--') && val) out.push([prop, val]);
  }
}

export function detectPartIO(decls, regs) {
  const declared = new Set(decls.map(([k]) => k));
  const referenced = new Set();
  for (const [, v] of decls) {
    for (const m of v.matchAll(/var\(\s*(--[\w-]+)/g)) referenced.add(m[1]);
  }
  // External color inputs: referenced but never declared in this rule
  const inputs = [...referenced].filter((p) => !declared.has(p));
  // Candidate output: prefer --gamut-out, --gamut-text, or last declared <color> property
  let outProp = null;
  for (const pref of ['--gamut-out', '--gamut-text', '--gamut-bg-out', '--gamut-c']) {
    if (declared.has(pref)) { outProp = pref; break; }
  }
  if (!outProp) {
    for (let i = decls.length - 1; i >= 0; i--) {
      const [p] = decls[i];
      if (regs.get(p)?.syntax === '<color>') { outProp = p; break; }
    }
  }
  if (!outProp && decls.length) outProp = decls[decls.length - 1][0];
  return { inputs, outProp };
}

// --- Balanced paren helper ---
function findClosingParen(str, openIdx) {
  let depth = 1;
  for (let i = openIdx + 1; i < str.length; i++) {
    if (str[i] === '(') depth++;
    else if (str[i] === ')') { depth--; if (depth === 0) return i; }
  }
  return -1;
}

function splitTopArgs(str) {
  const out = [];
  let depth = 0, start = 0;
  for (let i = 0; i < str.length; i++) {
    if (str[i] === '(') depth++;
    else if (str[i] === ')') depth--;
    else if (depth === 0 && str[i] === ',') {
      out.push(str.slice(start, i));
      start = i + 1;
    }
  }
  out.push(str.slice(start));
  return out;
}

// --- Guard candidate finder ---
export function findGuardCandidates(decls) {
  const cands = [];
  for (let dIdx = 0; dIdx < decls.length; dIdx++) {
    const [prop, val] = decls[dIdx];
    // 1. max(tiny, expr) or max(expr, tiny) where 0 < tiny <= 1e-2
    for (const m of val.matchAll(/\bmax\(/g)) {
      const openIdx = m.index + 3;
      const closeIdx = findClosingParen(val, openIdx);
      if (closeIdx === -1) continue;
      const inner = val.slice(openIdx + 1, closeIdx);
      const args = splitTopArgs(inner);
      if (args.length !== 2) continue;
      const a0 = args[0].trim(), a1 = args[1].trim();
      const n0 = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(a0) ? Number(a0) : NaN;
      const n1 = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(a1) ? Number(a1) : NaN;
      if (n0 > 0 && n0 <= 1e-2) {
        cands.push({
          kind: 'max-floor', prop, dIdx, start: m.index, end: closeIdx + 1,
          orig: val.slice(m.index, closeIdx + 1),
          repl: `(${a1})`,
          savedBytes: (closeIdx + 1 - m.index) - (a1.length + 2),
        });
      } else if (n1 > 0 && n1 <= 1e-2) {
        cands.push({
          kind: 'max-floor', prop, dIdx, start: m.index, end: closeIdx + 1,
          orig: val.slice(m.index, closeIdx + 1),
          repl: `(${a0})`,
          savedBytes: (closeIdx + 1 - m.index) - (a0.length + 2),
        });
      }
    }
    // 2. + tiny (e.g. + 1e-30, + 1e-9, + .000001)
    for (const m of val.matchAll(/\s*\+\s*((?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)/gi)) {
      const num = Number(m[1]);
      if (num > 0 && num <= 1e-6) {
        cands.push({
          kind: 'add-eps', prop, dIdx, start: m.index, end: m.index + m[0].length,
          orig: m[0],
          repl: '',
          savedBytes: m[0].length,
        });
      }
    }
    // 3. clamp(0, expr, 1)
    for (const m of val.matchAll(/\bclamp\(/g)) {
      const openIdx = m.index + 5;
      const closeIdx = findClosingParen(val, openIdx);
      if (closeIdx === -1) continue;
      const args = splitTopArgs(val.slice(openIdx + 1, closeIdx));
      if (args.length === 3 && Number(args[0].trim()) === 0 && Number(args[2].trim()) === 1) {
        const mid = args[1].trim();
        cands.push({
          kind: 'clamp-01', prop, dIdx, start: m.index, end: closeIdx + 1,
          orig: val.slice(m.index, closeIdx + 1),
          repl: `(${mid})`,
          savedBytes: (closeIdx + 1 - m.index) - (mid.length + 2),
        });
      }
    }
  }
  return cands;
}

// --- High-precision numeric literal finder ---
export function findDigitCandidates(decls, minSigFigs = 6) {
  const cands = [];
  for (let dIdx = 0; dIdx < decls.length; dIdx++) {
    const [prop, val] = decls[dIdx];
    const numRe = /(?<![\w.-])(\d*\.\d+(?:e[+-]?\d+)?|\d+e[+-]?\d+)/gi;
    for (const m of val.matchAll(numRe)) {
      const raw = m[1];
      const num = Number(raw);
      if (!Number.isFinite(num) || num === 0) continue;
      const mant = raw.split(/e/i)[0].replace(/^0+\.?0*/, '').replace('.', '');
      if (mant.length < minSigFigs) continue;
      cands.push({ prop, dIdx, start: m.index, end: m.index + raw.length, raw, num, sigFigs: mant.length });
    }
  }
  return cands;
}

function formatTrimmed(num, sigFigs) {
  let s = Number(num.toPrecision(sigFigs)).toString();
  if (s.startsWith('0.')) s = s.slice(1);
  else if (s.startsWith('-0.')) s = '-' + s.slice(2);
  return s;
}

// --- Build input assignments for a corpus sample ---
function buildInputMaps(inputProps, corpus) {
  if (inputProps.length === 0) return [{}];
  const colorProps = inputProps.filter((p) => !/(ratio|amount|weight|step|angle|hue|sat|light|luma|gain|scale|alpha|pct|mode|method|target|space|gamma|temp|kelvin|duv|exp)/i.test(p));
  const useProps = colorProps.length ? colorProps : [inputProps[0]];
  const out = [];
  for (let i = 0; i < corpus.length; i++) {
    const map = {};
    for (let k = 0; k < useProps.length; k++) {
      // For multi-color parts (fg/bg or de-a/de-b), pair distinct corpus entries
      map[useProps[k]] = corpus[(i + k * 37) % corpus.length];
    }
    out.push(map);
  }
  return out;
}

function diffResult(eng, a, b, scale = 255) {
  if (typeof a === 'number' || typeof b === 'number') {
    if (Number.isNaN(a) !== Number.isNaN(b)) return Infinity;
    if (Number.isNaN(a)) return 0;
    return Math.abs(a - b);
  }
  // Both are { space, rgba }
  const sameSpace = a.space === b.space;
  const va = sameSpace ? a.rgba : convert(eng, a.space, 'srgb', a.rgba);
  const vb = sameSpace ? b.rgba : convert(eng, b.space, 'srgb', b.rgba);
  let maxD = 0;
  for (let i = 0; i < 4; i++) {
    const x = va[i] ?? 0, y = vb[i] ?? 0;
    if (Number.isNaN(x) !== Number.isNaN(y)) return Infinity;
    if (Number.isNaN(x)) continue;
    const d = Math.abs(x - y) * scale;
    if (d > maxD) maxD = d;
  }
  return maxD;
}

function hasNaN(res) {
  if (typeof res === 'number') return Number.isNaN(res);
  return res.rgba.some((x) => typeof x === 'number' && Number.isNaN(x));
}

// --- Core 3-engine guard audit ---
export function auditGuards(decls, regs, { inputProps, outProp, n = 150, tol = 0.05, scale = 255, corpus } = {}) {
  const samples = corpus ?? adversarialColors(n);
  const inputMaps = buildInputMaps(inputProps, samples);
  const cands = findGuardCandidates(decls);

  // Precompute baseline across all 3 engines
  const base = {};
  for (const eng of ENGINES_ALL) {
    base[eng] = inputMaps.map((inp) => evalDeclBlock(eng, decls, regs, inp, outProp));
  }

  const results = [];
  for (const c of cands) {
    const mutDecls = decls.map((d, idx) => idx === c.dIdx
      ? [d[0], d[1].slice(0, c.start) + c.repl + d[1].slice(c.end)]
      : d);
    let dead = true;
    const perEngine = {};
    for (const eng of ENGINES_ALL) {
      let maxErr = 0, witness = null, nanLeaks = 0;
      for (let i = 0; i < inputMaps.length; i++) {
        let res;
        try {
          res = evalDeclBlock(eng, mutDecls, regs, inputMaps[i], outProp);
        } catch {
          res = { space: 'srgb', rgba: [NaN, NaN, NaN, NaN] };
        }
        const bRes = base[eng][i];
        if (hasNaN(res) && !hasNaN(bRes)) {
          nanLeaks++;
          if (!witness) witness = inputMaps[i];
          maxErr = Infinity;
          continue;
        }
        const d = diffResult(eng, bRes, res, scale);
        if (d > maxErr) { maxErr = d; witness = inputMaps[i]; }
      }
      perEngine[eng] = { maxErr, nanLeaks, witness };
      if (nanLeaks > 0 || maxErr > tol) dead = false;
    }
    results.push({ ...c, dead, perEngine });
  }
  return results;
}

// --- Core 3-engine digit precision audit ---
export function auditDigits(decls, regs, { inputProps, outProp, n = 150, tol = 0.05, scale = 255, minSigFigs = 6, corpus } = {}) {
  const samples = corpus ?? adversarialColors(n);
  const inputMaps = buildInputMaps(inputProps, samples);
  const cands = findDigitCandidates(decls, minSigFigs);

  const base = {};
  for (const eng of ENGINES_ALL) {
    base[eng] = inputMaps.map((inp) => evalDeclBlock(eng, decls, regs, inp, outProp));
  }

  const results = [];
  for (const c of cands) {
    let bestStr = c.raw, bestErr = 0, bestSig = c.sigFigs;
    for (let sf = c.sigFigs - 1; sf >= 2; sf--) {
      const trimmed = formatTrimmed(c.num, sf);
      if (trimmed.length >= c.raw.length) continue;
      const mutDecls = decls.map((d, idx) => idx === c.dIdx
        ? [d[0], d[1].slice(0, c.start) + trimmed + d[1].slice(c.end)]
        : d);
      let worst = 0;
      for (const eng of ENGINES_ALL) {
        for (let i = 0; i < inputMaps.length; i++) {
          const res = evalDeclBlock(eng, mutDecls, regs, inputMaps[i], outProp);
          const d = diffResult(eng, base[eng][i], res, scale);
          if (d > worst) worst = d;
        }
      }
      if (worst <= tol) {
        bestStr = trimmed;
        bestErr = worst;
        bestSig = sf;
      } else {
        break;
      }
    }
    if (bestStr !== c.raw) {
      results.push({
        prop: c.prop, raw: c.raw, trimmed: bestStr,
        savedBytes: c.raw.length - bestStr.length,
        sigFigs: `${c.sigFigs}->${bestSig}`, maxErr: bestErr,
      });
    }
  }
  return results;
}

// --- Core 3-engine differential fuzzer ---
export function fuzzDecls(decls, regs, { inputProps, outProp, n = 500, scale = 255, corpus } = {}) {
  const samples = corpus ?? adversarialColors(n);
  const inputMaps = buildInputMaps(inputProps, samples);
  let maxCrossDiv = 0, worstDivInput = null, worstDivVals = null;
  const nanCounts = { Chrome: 0, WebKit: 0, Firefox: 0 };
  const nanWitness = { Chrome: null, WebKit: null, Firefox: null };

  for (const inp of inputMaps) {
    const out = {};
    for (const eng of ENGINES_ALL) {
      out[eng] = evalDeclBlock(eng, decls, regs, inp, outProp);
      if (hasNaN(out[eng])) {
        nanCounts[eng]++;
        if (!nanWitness[eng]) nanWitness[eng] = inp;
      }
    }
    for (const [e1, e2] of [['Chrome', 'WebKit'], ['Chrome', 'Firefox'], ['WebKit', 'Firefox']]) {
      const d = diffResult(e1, out[e1], out[e2], scale);
      if (Number.isFinite(d) && d > maxCrossDiv) {
        maxCrossDiv = d; worstDivInput = inp; worstDivVals = out;
      }
    }
  }
  return { count: inputMaps.length, maxCrossDiv, worstDivInput, worstDivVals, nanCounts, nanWitness };
}

// --- Built-in zero-browser self-test ---
function runSelfTest() {
  let ok = true;
  const assert = (cond, msg) => {
    if (!cond) { console.error(`  FAIL self-test: ${msg}`); ok = false; }
    else console.log(`  PASS self-test: ${msg}`);
  };

  // 1. Guard audit: dead guard vs Firefox 0/0 needed guard
  const regs = new Map([['--out', { syntax: '<color>', initial: 'color(srgb-linear 0 0 0 / 1)' }]]);
  const decls = [
    ['--out', 'color(from var(--in) srgb-linear calc(r / max(1e-30, r + 1)) calc(r / max(1e-30, r)) calc(clamp(0, r, 1)) / 1)'],
  ];
  const gRes = auditGuards(decls, regs, { inputProps: ['--in'], outProp: '--out', n: 40, tol: 1e-4, scale: 1 });
  const deadGuard = gRes.find((x) => x.orig.includes('r + 1'));
  const neededGuard = gRes.find((x) => x.orig === 'max(1e-30, r)');
  const clampGuard = gRes.find((x) => x.kind === 'clamp-01');
  assert(deadGuard && deadGuard.dead === true, 'max(1e-30, r + 1) classified DEAD across all 3 engines');
  assert(neededGuard && neededGuard.dead === false && neededGuard.perEngine.Firefox.maxErr > 0.5,
    'max(1e-30, r) in r / max(1e-30, r) classified NEEDED (0/0 divergence caught)');
  assert(clampGuard && clampGuard.dead === false, 'clamp(0, r, 1) classified NEEDED (OOG P3/Rec2020 caught)');

  // 2. Digit trim audit: over-precise constant vs sensitive constant
  const dDecls = [
    ['--out', 'color(from var(--in) srgb-linear calc(0.212600001 * r + 0.715200003 * g + 0.072200001 * b) 0 0 / 1)'],
  ];
  const dRes = auditDigits(dDecls, regs, { inputProps: ['--in'], outProp: '--out', n: 40, tol: 0.05, scale: 255 });
  assert(dRes.length === 3 && dRes[0].trimmed === '.2126', `over-precise constants trimmed (${dRes.map((x) => `${x.raw}->${x.trimmed}`).join(', ')})`);

  // 3. Real gamutant part parse + evaluate (dist/parts/contrast-score.css)
  const csPath = new URL('../dist/parts/contrast-score.css', import.meta.url);
  const parsed = parsePartCss(readFileSync(csPath, 'utf8'));
  const io = detectPartIO(parsed.decls, parsed.regs);
  const fz = fuzzDecls(parsed.decls, parsed.regs, { inputProps: io.inputs, outProp: io.outProp, n: 40, scale: 1 });
  assert(typeof io.outProp === 'string' && io.outProp.startsWith('--gamut--') && fz.nanCounts.Chrome === 0 && fz.nanCounts.WebKit === 0 && fz.nanCounts.Firefox === 0,
    `dist/parts/contrast-score.css evaluated cleanly across 3 engines (${fz.count} samples, out=${io.outProp}, 0 NaNs, max 3-engine diff=${fz.maxCrossDiv.toFixed(2)} raw code steps)`);

  process.exit(ok ? 0 : 1);
}

// --- CLI ---
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.includes('--self-test')) runSelfTest();

  const mode = args.find((a) => a === '--audit-guards' || a === '--audit-digits' || a === '--fuzz');
  const file = args.find((a) => !a.startsWith('--'));
  if (!mode || !file) {
    console.error('Usage: twin-shrink.mjs [--self-test | --audit-guards | --audit-digits | --fuzz] <part.css> [--out=--prop] [--n=150] [--tol=0.05] [--scale=255]');
    process.exit(2);
  }
  const getFlag = (prefix, fallback) => {
    const f = args.find((a) => a.startsWith(prefix));
    return f ? f.slice(prefix.length) : fallback;
  };
  const n = Number(getFlag('--n=', mode === '--fuzz' ? 500 : 150));
  const tol = Number(getFlag('--tol=', 0.05));
  const scale = Number(getFlag('--scale=', 255));
  const parsed = parsePartCss(readFileSync(file, 'utf8'));
  const io = detectPartIO(parsed.decls, parsed.regs);
  const outProp = getFlag('--out=', io.outProp);

  console.log(`File: ${file} | inputs=[${io.inputs.join(', ')}] | out=${outProp} | decls=${parsed.decls.length}`);
  if (mode === '--audit-guards') {
    const res = auditGuards(parsed.decls, parsed.regs, { inputProps: io.inputs, outProp, n, tol, scale });
    const dead = res.filter((x) => x.dead);
    const needed = res.filter((x) => !x.dead);
    console.log(`Guards scanned: ${res.length} | DEAD: ${dead.length} (${dead.reduce((s, x) => s + Math.max(0, x.savedBytes), 0)} B raw) | NEEDED: ${needed.length}`);
    for (const d of dead) {
      const worst = Math.max(...ENGINES_ALL.map((e) => d.perEngine[e].maxErr));
      console.log(`  DEAD   [${d.kind}] ${d.prop}: ${d.orig} -> ${d.repl || '(remove)'} (save ${d.savedBytes} B, worst=${worst.toExponential(2)})`);
    }
    for (const k of needed) {
      const fails = ENGINES_ALL.filter((e) => k.perEngine[e].nanLeaks > 0 || k.perEngine[e].maxErr > tol)
        .map((e) => `${e}:${k.perEngine[e].nanLeaks ? `NaN(${k.perEngine[e].nanLeaks})` : k.perEngine[e].maxErr.toExponential(2)}@${JSON.stringify(k.perEngine[e].witness)}`)
        .join(' ');
      console.log(`  NEEDED [${k.kind}] ${k.prop}: ${k.orig} | ${fails}`);
    }
  } else if (mode === '--audit-digits') {
    const res = auditDigits(parsed.decls, parsed.regs, { inputProps: io.inputs, outProp, n, tol, scale });
    console.log(`Trimmable constants: ${res.length} (${res.reduce((s, x) => s + x.savedBytes, 0)} B raw)`);
    for (const r of res) {
      console.log(`  TRIM ${r.prop}: ${r.raw} -> ${r.trimmed} (${r.sigFigs}, save ${r.savedBytes} B, worst=${r.maxErr.toExponential(2)})`);
    }
  } else if (mode === '--fuzz') {
    const res = fuzzDecls(parsed.decls, parsed.regs, { inputProps: io.inputs, outProp, n, scale });
    console.log(`Fuzzed ${res.count} inputs across Chrome/WebKit/Firefox: NaNs=${JSON.stringify(res.nanCounts)} | max 3-engine diff=${res.maxCrossDiv.toExponential(3)} (scale=${scale})`);
    if (res.worstDivInput) console.log(`  worst witness: ${JSON.stringify(res.worstDivInput)}`);
  }
}
