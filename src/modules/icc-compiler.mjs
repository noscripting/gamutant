// Build-time compilers for ICC v2/v4 color profiles and font-free 3D `.cube` LUTs (pure Node ESM, zero runtime JS).
// - compileIccProfile(bytes, name, { intent = 1 })  matrix/TRC, v2 lut8/lut16 (A2B + B2A + gamt), v4 mAB/mBA
// - proofIccProfile(bytes, name, tokens, { intent = 1 })  print-preview proof chain on :root tokens
// - compileCubeLut(cubeText, { name = 'custom', ...opts })  zero-font live tetrahedral 3D `.cube` LUT compiler
// - evalCubeTetra(cube, rgb)  exact 4-corner Kasson/Sakamoto 6-simplex tetrahedral evaluation
import {
  read as readIccProfile,
  transform as iccTransform,
  lutTag,
  parseCube,
  evalCube,
} from '../vendor/v04-icc.mjs';
import { compileLiveCubeLut } from './lut.mjs';

const keep = (name, expr) => {
  const p = `${name}-`;
  return {
    props: ['e', 'a', 'b', 'c'].map((k) => `@property ${p}${k} { syntax: '<number>'; inherits: false; initial-value: 0; }`),
    decls: [
      `${p}e: round(down, log(max(abs(${expr}), 1e-290), 2));`,
      `${p}a: round(to-zero, ${expr} * pow(2, 17 - var(${p}e)));`,
      `${p}b: round(to-zero, rem(${expr} * pow(2, 17 - var(${p}e)), 1) * 524288);`,
      `${p}c: calc(rem(${expr} * pow(2, 36 - var(${p}e)), 1) * 524288);`,
      `${name}: calc((var(${p}a) + var(${p}b) / 524288 + var(${p}c) / 274877906944) * pow(2, var(${p}e) - 17));`,
    ],
  };
};

const N = (x) => +x;

const keepAll = (decls, names) => {
  const props = [], out = [];
  for (const d of decls) {
    const m = d.match(/^(--[\w-]+): (.*);$/s);
    if (m && names.has(m[1]) && /-t\d+-\d+$/.test(m[1])) {
      props.push(`@property ${m[1]} { syntax: '<number>'; inherits: false; initial-value: 0; }`);
      out.push(d);
    } else if (m && names.has(m[1])) {
      const k = keep(m[1], `(${m[2]})`);
      props.push(...k.props);
      out.push(...k.decls);
    } else {
      out.push(d);
    }
  }
  return { props, decls: out };
};

const tableAt = (v, x) => {
  const n = v.length - 1;
  const keepIdx = v.map((y, i) => i === 0 || i === n || Math.abs(y - (v[i - 1] + v[i + 1]) / 2) > 1e-7);
  const k = v.map((_, i) => i).filter((i) => keepIdx[i]);
  return `calc(${k.map((i, j) => {
    const a = k[j - 1] ?? i, c = k[j + 1] ?? i;
    const up = i === a ? '1' : `progress(${x} * ${n}, ${a}, ${i})`;
    const down = i === c ? '1' : `progress(${x} * ${n}, ${c}, ${i})`;
    return `${N(v[i])} * min(${up}, ${down})`;
  }).join(' + ')})`;
};

const paraAt = ({ fn, p: [g, a = 1, b = 0, c = 0, d = 0, e = 0, f = 0] }, x) => {
  const pw = (lin) => `pow(max(0, ${lin}), ${N(g)})`;
  if (fn === 0) return `${pw(x)}`;
  if (fn === 1) return `calc(${pw(`${N(a)} * ${x} + ${N(b)}`)} * sign(max(0, ${x} + ${N(b / a)})))`;
  if (fn === 2) return `calc(${pw(`${N(a)} * ${x} + ${N(b)}`)} * sign(max(0, ${x} + ${N(b / a)})) + ${N(c)})`;
  const lo = fn === 3 ? `${N(c)} * ${x}` : `${N(c)} * ${x} + ${N(f)}`;
  const hi = fn === 3 ? pw(`${N(a)} * ${x} + ${N(b)}`) : `${pw(`${N(a)} * ${x} + ${N(b)}`)} + ${N(e)}`;
  return `calc(${lo} + sign(max(0, ${x} - ${N(d)})) * (${hi} - (${lo})))`;
};

const curveAt = (c, x) => (c.kind === 'identity' ? x : c.kind === 'para' ? paraAt(c, x) : tableAt(c.v, x));

function lutDecls({ I, O, G, grid, inT, outT }, P, input) {
  const g = (d) => `var(${P}-g${d})`, tent = (d, i) => `var(${P}-t${d}-${i})`;
  const decls = [];
  for (let d = 0; d < I; d++) {
    const ident = inT[d].every((y, i) => Math.abs(y - i / (inT[d].length - 1)) < 1e-6);
    decls.push(`${P}-g${d}: ${ident ? input(d) : tableAt(inT[d], input(d))};`);
    for (let i = 0; i < G; i++) decls.push(`${P}-t${d}-${i}: max(0, 1 - abs(${g(d)} * ${G - 1} - ${i}));`);
  }
  const sum = (o, d, base) => {
    const parts = [];
    for (let i = 0; i < G; i++) {
      const idx = base * G + i;
      if (d === I - 1) {
        const v = grid[idx * O + o];
        if (v) parts.push(`${N(v)} * ${tent(d, i)}`);
      } else {
        const inner = sum(o, d + 1, idx);
        if (inner) parts.push(`${tent(d, i)} * (${inner})`);
      }
    }
    return parts.join(' + ');
  };
  for (let o = 0; o < O; o++) {
    decls.push(`${P}-s${o}: calc(${sum(o, 0, 0) || 0});`);
    const ident = outT[o].every((y, i) => Math.abs(y - i / (outT[o].length - 1)) < 1e-6);
    decls.push(`${P}-o${o}: ${ident ? `var(${P}-s${o})` : tableAt(outT[o], `var(${P}-s${o})`)};`);
  }
  const props = [
    ...Array.from({ length: I }, (_, d) => [`g${d}`, ...Array.from({ length: G }, (_, i) => `t${d}-${i}`)]).flat(),
    ...Array.from({ length: O }, (_, k) => [`s${k}`, `o${k}`]).flat(),
  ];
  return { decls, props, o: (k) => `var(${P}-o${k})` };
}

function mabDecls(tag, P, input) {
  const { dir, I, O, aCurves, clut, mCurves, matrix, bCurves } = tag;
  const decls = [], props = [];
  const add = (id, expr) => { decls.push(`${P}-${id}: ${expr};`); props.push(id); return `var(${P}-${id})`; };
  const applyCurves = (cs, xs, pfx) => cs.map((c, i) => add(`${pfx}${i}`, curveAt(c, `clamp(0, ${xs[i]}, 1)`)));
  const applyMat = (m, xs, pfx) => [0, 1, 2].map((r) =>
    add(`${pfx}${r}`, `clamp(0, calc(${N(m[3 * r])} * ${xs[0]} + ${N(m[3 * r + 1])} * ${xs[1]} + ${N(m[3 * r + 2])} * ${xs[2]} + ${N(m[9 + r])}), 1)`),
  );
  const applyClut = (cl, xs, pfx) => {
    const dims = cl.dims, nIn = dims.length;
    for (let d = 0; d < nIn; d++) {
      for (let i = 0; i < dims[d]; i++) add(`t${d}-${i}`, `max(0, 1 - abs(${xs[d]} * ${dims[d] - 1} - ${i}))`);
    }
    const tent = (d, i) => `var(${P}-t${d}-${i})`;
    const sum = (o, d, base) => {
      const parts = [];
      for (let i = 0; i < dims[d]; i++) {
        const idx = base * dims[d] + i;
        if (d === nIn - 1) {
          const v = cl.grid[idx * O + o];
          if (v) parts.push(`${N(v)} * ${tent(d, i)}`);
        } else {
          const inner = sum(o, d + 1, idx);
          if (inner) parts.push(`${tent(d, i)} * (${inner})`);
        }
      }
      return parts.join(' + ');
    };
    return Array.from({ length: O }, (_, o) => add(`${pfx}${o}`, `calc(${sum(o, 0, 0) || 0})`));
  };
  let cur = Array.from({ length: I }, (_, d) => input(d));
  if (dir === 'A2B') {
    cur = applyCurves(aCurves, cur, 'a');
    if (clut) cur = applyClut(clut, cur, 's');
    cur = applyCurves(mCurves, cur, 'm');
    if (matrix) cur = applyMat(matrix, cur, 'mx');
    cur = applyCurves(bCurves, cur, 'o');
  } else {
    cur = applyCurves(bCurves, cur, 'b');
    if (matrix) cur = applyMat(matrix, cur, 'mx');
    cur = applyCurves(mCurves, cur, 'm');
    if (clut) cur = applyClut(clut, cur, 's');
    cur = applyCurves(aCurves, cur, 'o');
  }
  return { decls, props, o: (k) => cur[k] };
}

// For a matrix/TRC, consume the three unrounded curves once, as the
// coordinates of a relative color. Linear runs in a table need one ramp.
// The fallback is additive. A supported range test evaluates one segment.
function rangeTree(lo, hi, key, threshold, leaf) {
  if (hi - lo === 1) return leaf(lo);
  const mid = (lo + hi) >> 1;
  const branch = (a, b) => rangeTree(a, b, key, threshold, leaf);
  return 'if(style(' + key + ' < ' + threshold(mid) + '):' + branch(lo, mid) + ';else:' + branch(mid, hi) + ')';
}

const rangeSupport = '@supports (color:if(style(--x < 1):red;else:blue))';
function coordinates(P) {
  const keys = [0, 1, 2].map(i => P + '-x' + i);
  const rules = keys.map(k => '@property ' + k + '{syntax:"<number>";inherits:false;initial-value:0}');
  const inputs = keys.map((k, i) => k + ':clamp(0,var(--gamut-profile-' + (i + 1) + ',0),1)');
  return { keys, rules, inputs };
}

function matrixSheet(t, P, cls) {
  const { keys, inputs, rules } = coordinates(P);
  const table = t.curves.some(c => c.kind === 'table');
  const lanes = t.curves.map((c, j) => {
    const x = table ? 'var(' + keys[j] + ')' : 'clamp(0,var(--gamut-profile-' + (j + 1) + ',0),1)';
    if (c.kind !== 'table') {
      const y = curveAt(c, x);
      return [y, y];
    }
    const v = c.v, n = v.length - 1;
    const knots = v.map((_, i) => i).filter(i => !i || i === n || Math.abs(2 * v[i] - v[i - 1] - v[i + 1]) > 1e-12);
    const run = i => {
      const a = knots[i], b = knots[i + 1], delta = v[b] - v[a];
      return { a, b, delta };
    };
    const ramp = knots.slice(1).flatMap((_, i) => {
      const { a, b, delta } = run(i);
      return delta ? [delta + '*progress(' + x + '*' + n + ',' + a + ',' + b + ')'] : [];
    });
    const piece = rangeTree(0, knots.length - 1, keys[j], i => knots[i] / n, i => {
      const { a, b, delta } = run(i);
      return '(' + v[a] + ' + (' + x + '*' + n + ' - ' + a + ')*' + (delta / (b - a)) + ')';
    });
    return ['calc(' + [v[0], ...ramp].join(' + ') + ')', 'calc(' + piece + ')'];
  });
  const rows = [0, 1, 2].map(i => 'calc(' + t.columns.map((col, j) => col[i] + '*' + 'xyz'[j]).join(' + ') + ')');
  const value = i => '--gamut-out:color(from color(xyz-d50 ' + lanes.map(l => l[i]).join(' ') + ') xyz-d50 ' + rows.join(' ') + ')';
  if (!table) return cls + '{' + value(0) + '}\n';
  return rules.join('') + cls + '{' + inputs.join(';') + ';' + value(0) + '}\n' +
    rangeSupport + '{' + cls + '{' + value(1) + '}}\n';
}

// A linear grid has one even and one odd neighbor per axis. The nearest
// index of each parity is selected by a range tree. The triangular wave
// is the odd neighbor's weight, including both ends. This uses each grid
// sample once in the sheet and visits eight leaves to evaluate one color.
function gridSheet(t, P, cls) {
  const { G, grid, bits } = t, last = G - 1, scale = bits === 8 ? 255 : 65535;
  const { keys, rules, inputs } = coordinates(P);
  const x = keys.map(k => 'var(' + k + ')');
  const code = i => Math.round(grid[i] * scale);
  const divisor = bits === 8 ? 1 : 256;
  function branch(d, base) {
    if (d === 3) {
      const i = base * 3;
      return 'lab(' + [grid[i] * 100, code(i + 1) / divisor - 128, code(i + 2) / divisor - 128].join(' ') + ')';
    }
    const side = parity => rangeTree(0, Math.ceil((G - parity) / 2), keys[d],
      i => (2 * i + parity - 1) / last, i => branch(d + 1, base * G + 2 * i + parity));
    const a = side(0), b = side(1);
    if (a === b) return a;
    const odd = 'calc(100%*(1 - abs(mod(' + x[d] + '*' + last + ',2) - 1)))';
    return 'color-mix(in lab,' + a + ',' + b + ' ' + odd + ')';
  }
  // The v2 16-bit L endpoint is 65280. Scale after interpolation so a
  // code above that endpoint is not prematurely clamped at the vertex.
  const tree = branch(0, 0);
  const value = bits === 8 ? tree : 'lab(from ' + tree + ' calc(l*65535/65280) a b)';

  // On engines without range dispatch, only the innermost tents have
  // high reuse. Reduce constant subtrees and omit all-zero contributions.
  const tents = [], fallback = [];
  const tent = (d, i) => 'max(0,1 - abs(' + x[d] + '*' + last + ' - ' + i + '))';
  const slot = (k, expr) => {
    const name = P + '-' + k;
    fallback.push('@property ' + name + '{syntax:"<number>";inherits:false;initial-value:0}');
    tents.push(name + ':' + expr);
    return 'var(' + name + ')';
  };
  const inner = Array.from({ length: G }, (_, i) => slot('t' + i, tent(2, i)));
  function sum(d, base, c) {
    if (d === 3) return String(code(base * 3 + c));
    const row = Array.from({ length: G }, (_, i) => sum(d + 1, base * G + i, c));
    if (row.every(y => y === row[0])) return row[0];
    return '(' + row.flatMap((y, i) => y === '0' ? [] : [(d === 2 ? inner[i] : tent(d, i)) + '*' + y]).join(' + ') + ')';
  }
  const [l, a, b] = [0, 1, 2].map(i => slot('c' + i, 'calc(' + sum(0, 0, i) + ')'));
  const flat = 'lab(calc(' + l + '/' + (bits === 8 ? 2.55 : 652.8) + ') calc(' + a + '/' +
    divisor + ' - 128) calc(' + b + '/' + divisor + ' - 128))';
  return rules.join('') + cls + '{' + inputs.join(';') + '}\n' +
    rangeSupport + '{' + cls + '{--gamut-out:' + value + '}}\n' +
    rangeSupport.replace('@supports ', '@supports not ') + '{' + fallback.join('') +
    cls + '{' + tents.join(';') + ';--gamut-out:' + flat + '}}\n';
}

function plainLabGrid(t, pcs) {
  if (pcs !== 'Lab' || t.I !== 3 || t.O !== 3 || t.dims.some(n => n !== t.dims[0] || n < 2 || n > 17)) return;
  if (t.kind === 'mab') {
    if (t.matrix || !t.clut || t.bits !== 8 ||
        [...t.aCurves, ...t.mCurves, ...t.bCurves].some(c => c.kind !== 'identity')) return;
    return { grid: t.clut.grid, bits: 8, G: t.dims[0] };
  }
  if (t.kind === 'lut' && [...t.inT, ...t.outT].every(v => v.every((y, i) => y === i / (v.length - 1)))) return t;
}

export function compileIccProfile(bytes, name, opts = 1) {
  const intent = typeof opts === 'number' ? opts : (opts?.intent ?? 1);
  const pr = readIccProfile(bytes), t = iccTransform(pr, intent), P = `--_cp-${name}`, cls = `.color-profile-${name}`;
  const head = `/* ${cls}: ICC profile (v${pr.version}, ${pr.cls}, ${pr.space} to ${pr.pcs}) from ${t.tag}, intent ${intent}. In: --gamut-profile-1 to -${t.kind === 'lut' || t.kind === 'mab' ? t.I : 3}. Out: --gamut-out. */`;
  if (t.kind === 'matrix') return head + '\n' + matrixSheet(t, P, cls);
  const grid = plainLabGrid(t, pr.pcs);
  let sheet = head + '\n';
  if (grid) sheet += gridSheet(grid, P, cls);
  if (t.kind === 'mab') {
    if (!grid) {
      const L = mabDecls(t, P, (d) => `var(--gamut-profile-${d + 1}, 0)`), o = L.o;
      const out = pr.pcs === 'Lab'
        ? `lab(calc(${o(0)} * 100) calc(${o(1)} * 255 - 128) calc(${o(2)} * 255 - 128))`
        : `color(xyz-d50 ${[0, 1, 2].map((k) => `calc(${o(k)} * ${N(65535 / 32768)})`).join(' ')})`;
      const LK = keepAll(L.decls, new Set(L.props.map((n) => `${P}-${n}`)));
      sheet += `${LK.props.join('\n')}\n${cls} {\n  ${LK.decls.join('\n  ')}\n  --gamut-out: ${out};\n}\n`;
    }
    let b2a = null;
    try { b2a = iccTransform(pr, intent, 'B2A'); } catch {}
    if (b2a && b2a.kind === 'mab' && pr.pcs === 'Lab') {
      const Q = `${P}-ink`, enc = ['var(--gamut-lab-l, 0) / 100', '(var(--gamut-lab-a, 0) + 128) / 255', '(var(--gamut-lab-b, 0) + 128) / 255'];
      const K = mabDecls(b2a, Q, (d) => `clamp(0, ${enc[d]}, 1)`), KK = keepAll(K.decls, new Set(K.props.map((n) => `${Q}-${n}`)));
      sheet += `/* ${cls}-ink: ${b2a.tag} (${b2a.dir} mBA) tag, PCS Lab to ${b2a.O} device channels. */\n${KK.props.join('\n')}\n${cls}-ink {\n  ${KK.decls.join('\n  ')}\n  ${Array.from({ length: b2a.O }, (_, k) => `--gamut-profile-${k + 1}: ${K.o(k)};`).join('\n  ')}\n}\n`;
    }
    return sheet;
  }
  if (t.kind !== 'lut') throw new Error(`${t.tag}: ${t.kind} is not compiled`);
  if (pr.space === 'XYZ') throw new Error('an XYZ-input LUT (its matrix stage) is not compiled');
  if (!grid) {
    const L = lutDecls(t, P, (d) => `var(--gamut-profile-${d + 1}, 0)`), o = L.o, bits = t.bits;
    let out;
    if (pr.pcs === 'Lab') {
      out = bits === 8
        ? `lab(calc(${o(0)} * 100) calc(${o(1)} * 255 - 128) calc(${o(2)} * 255 - 128))`
        : `lab(calc(${o(0)} * ${N(65535 / 65280 * 100)}) calc(${o(1)} * ${N(65535 / 256)} - 128) calc(${o(2)} * ${N(65535 / 256)} - 128))`;
    } else if (bits === 16) {
      out = `color(xyz-d50 ${[0, 1, 2].map((k) => `calc(${o(k)} * ${N(65535 / 32768)})`).join(' ')})`;
    } else {
      throw new Error('a lut8 with an XYZ PCS: ICC.1 allows none');
    }
    const LK = keepAll(L.decls, new Set(L.props.map((n) => `${P}-${n}`)));
    sheet += `${LK.props.join('\n')}\n${cls} {\n  ${LK.decls.join('\n  ')}\n  --gamut-out: ${out};\n}\n`;
  }
  let b2a = null;
  try { b2a = iccTransform(pr, intent, 'B2A'); } catch {}
  if (b2a && pr.pcs === 'Lab') {
    const Q = `${P}-ink`;
    const enc = b2a.bits === 8
      ? ['var(--gamut-lab-l, 0) / 100', '(var(--gamut-lab-a, 0) + 128) / 255', '(var(--gamut-lab-b, 0) + 128) / 255']
      : [`var(--gamut-lab-l, 0) * ${N(65280 / 65535 / 100)}`, `(var(--gamut-lab-a, 0) + 128) * ${N(256 / 65535)}`, `(var(--gamut-lab-b, 0) + 128) * ${N(256 / 65535)}`];
    const K = lutDecls(b2a, Q, (d) => `clamp(0, ${enc[d]}, 1)`), KK = keepAll(K.decls, new Set(K.props.map((n) => `${Q}-${n}`)));
    sheet += `/* ${cls}-ink: ${b2a.tag} tag, PCS Lab to ${b2a.O} device channels. */\n${KK.props.join('\n')}\n${cls}-ink {\n  ${KK.decls.join('\n  ')}\n  ${Array.from({ length: b2a.O }, (_, k) => `--gamut-profile-${k + 1}: ${K.o(k)};`).join('\n  ')}\n}\n`;
  }
  if (pr.tags.gamt && pr.pcs === 'Lab') {
    const gt = lutTag(pr, 'gamt'), Q = `${P}-gamt`;
    const enc = gt.bits === 8
      ? ['var(--gamut-lab-l, 0) / 100', '(var(--gamut-lab-a, 0) + 128) / 255', '(var(--gamut-lab-b, 0) + 128) / 255']
      : [`var(--gamut-lab-l, 0) * ${N(65280 / 65535 / 100)}`, `(var(--gamut-lab-a, 0) + 128) * ${N(256 / 65535)}`, `(var(--gamut-lab-b, 0) + 128) * ${N(256 / 65535)}`];
    const K = lutDecls(gt, Q, (d) => `clamp(0, ${enc[d]}, 1)`), KK = keepAll(K.decls, new Set(K.props.map((n) => `${Q}-${n}`)));
    sheet += `/* ${cls}-gamut: gamt tag, 0 where the color prints. */\n${KK.props.join('\n')}\n${cls}-gamut {\n  ${KK.decls.join('\n  ')}\n  --gamut-profile-gamut: ${K.o(0)};\n}\n`;
  }
  return sheet;
}

export function proofIccProfile(bytes, name, tokens, opts = 1) {
  const intent = typeof opts === 'number' ? opts : (opts?.intent ?? 1);
  const pr = readIccProfile(bytes), A = iccTransform(pr, intent, 'A2B'), B = iccTransform(pr, intent, 'B2A');
  if (pr.pcs !== 'Lab' || A.kind !== 'lut' || B.kind !== 'lut' || A.bits !== 8 || B.bits !== 8) {
    throw new Error('proofIccProfile reads lut8 A2B and B2A tags with a Lab PCS only');
  }
  const table = (v, x) => {
    const n = v.length - 1;
    if (v.every((y, i) => Math.abs(y - i / n) < 1e-6)) return x;
    return `(${v.map((y, i) => [y, i]).filter(([y]) => y).map(([y, i]) => `${N(y)} * max(0, 1 - abs(${x} * ${n} - ${i}))`).join(' + ') || 0})`;
  };
  const gridAt = ({ I, O, G, grid }, o, x) => {
    const tent = (d, i) => `max(0, 1 - abs(${x[d]} * ${G - 1} - ${i}))`;
    const sum = (d, base) => {
      const parts = [];
      for (let i = 0; i < G; i++) {
        const idx = base * G + i;
        if (d === I - 1) {
          const v = grid[idx * O + o];
          if (v) parts.push(`${N(v)} * ${tent(d, i)}`);
        } else {
          const inner = sum(d + 1, idx);
          if (inner) parts.push(`${tent(d, i)} * (${inner})`);
        }
      }
      return parts.join(' + ');
    };
    return `(${sum(0, 0) || 0})`;
  };
  const enc = ['progress(l, 0, 100)', 'progress(a, -128, 127)', 'progress(b, -128, 127)'];
  const x2 = ['(l / 100)', 'a', 'b'], x3 = ['(l / 100)', 'a', 'b', 'alpha'];
  const ink = (k) => table(B.outT[k], gridAt(B, k, x2));
  const out = (k) => table(A.outT[k], gridAt(A, k, x3));
  const identityInk = A.inT.every(v => v.every((y, i) => y === i / (v.length - 1)));
  // A fourth ink in alpha loses precision at a registered color boundary.
  // If there is no transfer between grids, nest the two relative colors.
  const inks = q => `lab(from var(${q}1) calc(${ink(0)} * 100) calc(${ink(1)}) calc(${ink(2)}) / calc(${ink(3)}))`;
  const stages = (src, q) => [
    `${q}1: lab(from ${src} calc(${table(B.inT[0], enc[0])} * 100) calc(${table(B.inT[1], enc[1])}) calc(${table(B.inT[2], enc[2])}));`,
    ...(identityInk ? [] : [
      `${q}2: ${inks(q)};`,
      `${q}3: lab(from var(${q}2) calc(${table(A.inT[0], x3[0])} * 100) calc(${table(A.inT[1], x3[1])}) calc(${table(A.inT[2], x3[2])}) / calc(${table(A.inT[3], x3[3])}));`,
    ]),
    `${q}4: lab(from ${identityInk ? inks(q) : `var(${q}3)`} calc(${out(0)} * 100) calc(${out(1)} * 255 - 128) calc(${out(2)} * 255 - 128) / 1);`,
  ];
  const reg = (n, inh) => `@property ${n} { syntax: '<color>'; inherits: ${inh}; initial-value: transparent; }`;
  const on = `:root.color-proof-${name} body, :root:has(.color-proof-${name}-toggle:checked) body`;
  return `/* Print preview of ${tokens.map((t) => `--${t}`).join(', ')} through ICC profile (v${pr.version}, ${pr.cls}, ${B.tag} then ${A.tag}). */
${tokens.map((t) => [reg(`--_cps-${t}`, true), ...(identityInk ? [1, 4] : [1, 2, 3, 4]).map((k) => reg(`--_cp${k}-${t}`, false))].join('\n')).join('\n')}
:root { ${tokens.map((t) => `--_cps-${t}: var(--${t});`).join(' ')} }
${tokens.map((t) => `${on} {\n  ${stages(`var(--_cps-${t})`, `--_cp-${t}-`).map((d) => d.replace(/--_cp-([\w-]+?)-(\d):/, '--_cp$2-$1:').replace(/var\(--_cp-([\w-]+?)-(\d)\)/g, 'var(--_cp$2-$1)')).join('\n  ')}\n  --${t}: var(--_cp4-${t});\n}`).join('\n')}
`;
}

// Exact 4-corner Kasson/Sakamoto 6-simplex tetrahedral evaluation on a parsed `.cube` table (ICC blue-fastest layout).
export function evalCubeTetra(cube, rgb) {
  const N0 = cube.size ?? cube.dims?.[0];
  const min = cube.domMin ?? cube.min ?? [0, 0, 0];
  const max = cube.domMax ?? cube.max ?? [1, 1, 1];
  const grid = cube.grid;
  const cells = N0 - 1;
  const pos = [0, 1, 2].map((i) => Math.max(0, Math.min(1, (rgb[i] - min[i]) / (max[i] - min[i]))) * cells);
  const idx = pos.map((u) => Math.min(cells - 1, Math.floor(u)));
  const [fr, fg, fb] = pos.map((u, i) => u - idx[i]);
  const a = fr >= fg ? 1 : 0, b = fg >= fb ? 1 : 0, c = fr >= fb ? 1 : 0;
  const v1 = [a * c, (1 - a) * b, (1 - c) * (1 - b)];
  const v2 = [1 - (1 - a) * (1 - c), 1 - a * (1 - b), 1 - c * b];
  const hi = Math.max(fr, fg, fb), lo = Math.min(fr, fg, fb);
  const mid = Math.min(Math.max(fr, fg), Math.max(fg, fb), Math.max(fr, fb));
  const w = [1 - hi, hi - mid, mid - lo, lo];
  const at = (dr, dg, db) => (((idx[0] + dr) * N0 + (idx[1] + dg)) * N0 + (idx[2] + db)) * 3;
  const offs = [at(0, 0, 0), at(v1[0], v1[1], v1[2]), at(v2[0], v2[1], v2[2]), at(1, 1, 1)];
  return [0, 1, 2].map((ch) =>
    w[0] * grid[offs[0] + ch] + w[1] * grid[offs[1] + ch] + w[2] * grid[offs[2] + ch] + w[3] * grid[offs[3] + ch],
  );
}

// Zero-font 3D `.cube` LUT compiler: compiles any `.cube` table directly onto pure CSS relative-color tetrahedral math.
export function compileCubeLut(cubeText, { name = 'custom', ...opts } = {}) {
  const m = /^\s*LUT_3D_SIZE\s+(\d+)/m.exec(cubeText);
  const size = m ? Number(m[1]) : 0;
  if (size < 2) throw new RangeError(`compileCubeLut: unsupported or missing LUT_3D_SIZE (${size})`);
  return compileLiveCubeLut(cubeText, { name, ...opts });
}

export { readIccProfile, iccTransform, lutTag, parseCube, evalCube };
