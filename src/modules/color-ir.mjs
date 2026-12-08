// Pure zero-dependency CSS 3/4-lane <color> IR helpers used by shipped bundle modules.
// Keeps build.mjs decoupled from hyperblock/audit lab tooling in modules/ir.mjs.
import { allocate, allocate4, mix4Channel } from '../lib/lanes.mjs';

export { allocate, allocate4, mix4Channel };

export const SPACE_CHANNELS = {
  'xyz-d65': ['x', 'y', 'z'],
  'xyz-d50': ['x', 'y', 'z'],
  'srgb-linear': ['r', 'g', 'b'],
  'display-p3-linear': ['r', 'g', 'b'],
  srgb: ['r', 'g', 'b'],
  oklab: ['l', 'a', 'b'],
  oklch: ['l', 'c', 'h'],
};

const BARE_IDENT = /^[a-z]+$/;

// 3-term linear combination preserving exact `c * v` spacing for test/constants-check.mjs.
export function dot3(row, vec = ['x', 'y', 'z'], { dropZero = false, dropOne = false } = {}) {
  const terms = [];
  for (let i = 0; i < 3; i++) {
    const m = row[i];
    if (dropZero && m === 0) continue;
    terms.push(dropOne && m === 1 ? vec[i] : `${m} * ${vec[i]}`);
  }
  return `(${terms.join(' + ').replace(/\+ -/g, '- ')})`;
}

// Wrap a single-space relative-color stage: bare keywords/none stay bare, expressions wrap in calc().
export function isSingleCall(s) {
  const m = /^(?:calc|clamp|min|max|round|mod|rem|var)\(/.exec(s);
  if (!m) return false;
  let d = 0;
  for (let i = m[0].length - 1; i < s.length; i++) {
    if (s[i] === '(') d++;
    else if (s[i] === ')' && !--d) return i === s.length - 1;
  }
  return false;
}

export function stageColor(src, chExprs, { space = 'xyz-d65', alpha = 'alpha', wrapBare = false } = {}) {
  const fmt = (e) => {
    const s = String(e);
    if (s === 'none' || (!wrapBare && BARE_IDENT.test(s))) return s;
    if (isSingleCall(s)) return s;
    return `calc(${s})`;
  };
  const fn = space === 'oklab' || space === 'oklch' ? `${space}(from ${src}` : `color(from ${src} ${space}`;
  return `${fn} ${chExprs.map(fmt).join(' ')} / ${alpha})`;
}

// 3x3 matrix multiply as one relative-color expression.
export function mat3Color(src, M, { space = 'xyz-d65', alpha = 'alpha', vec, dropZero = false, dropOne = false } = {}) {
  const kw = vec ?? SPACE_CHANNELS[space] ?? ['x', 'y', 'z'];
  const rows = M.map((r) => {
    const terms = [];
    for (let i = 0; i < 3; i++) {
      const m = r[i];
      if (dropZero && m === 0) continue;
      terms.push(dropOne && m === 1 ? kw[i] : `${m} * ${kw[i]}`);
    }
    return `calc(${terms.join(' + ').replace(/\+ -/g, '- ')})`;
  });
  return stageColor(src, rows, { space, alpha });
}

// Compose an ordered list of per-channel or 3-tuple stages into nested single-space relative colors.
export function pipelineColor(src, stages, { space = 'xyz-d65', alpha = 'alpha' } = {}) {
  let cur = src;
  for (const st of stages) {
    const sp = (st && typeof st === 'object' && !Array.isArray(st) && st.space) || space;
    const al = (st && typeof st === 'object' && !Array.isArray(st) && st.alpha) || alpha;
    const kw = SPACE_CHANNELS[sp] ?? ['x', 'y', 'z'];
    const spec = st && typeof st === 'object' && !Array.isArray(st) ? st.channels : st;
    const chs = typeof spec === 'function' ? kw.map((c, i) => spec(c, i)) : spec;
    cur = stageColor(cur, chs, { space: sp, alpha: al });
  }
  return cur;
}
