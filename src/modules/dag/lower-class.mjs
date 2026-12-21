// Pure-CSS Class Emitter for the Typed Color-Math DAG (`modules/dag/lower-class.mjs`).
//
// Lowers a scheduled DAG to pure CSS class rules with:
//   - Zero @function, zero @font-face (preserves Blink MatchedPropertiesCache)
//   - Zero `var(--typed-color, 0)` (WebKit safety by construction)
//   - Automatic WebKit Q3 HDR-safe none-hue guard ONLY where `guardNoneHue` is used
//   - Automatic @media / @container / @supports lowering for `select` & `readback`
//   - Canonical lexicographic declaration ordering within every rule (0 Firefox prop-order findings)
// SPDX-License-Identifier: MIT

import { FUNC_SPACES, fmtDagNum } from './ir.mjs';
import { childIds, usesRelativeChannel } from './schedule.mjs';
import {
  ALPHA_NOT_FIREFOX_SUPPORTS, ALPHA_SUPPORTS, COLOR_MIX_3_SUPPORTS,
  FIREFOX_SUPPORTS, IF_SUPPORTS, NOT_ALPHA_SUPPORTS, NOT_NATIVE_ALPHA_SUPPORTS, APPLE_SYSTEM_FONT,
  NOT_COLOR_MIX_3_SUPPORTS, NOT_FIREFOX_SUPPORTS, NOT_IF_SUPPORTS,
} from '../common.mjs';
import { WEBKIT_WITHOUT_IF } from '../capabilities.mjs';

const SUPPORTS_MAP = Object.freeze({
  alpha: ALPHA_SUPPORTS,
  'not-alpha': NOT_ALPHA_SUPPORTS,
  'not-native-alpha': NOT_NATIVE_ALPHA_SUPPORTS,
  'alpha-not-firefox': ALPHA_NOT_FIREFOX_SUPPORTS,
  firefox: FIREFOX_SUPPORTS,
  'not-firefox': NOT_FIREFOX_SUPPORTS,
  if: IF_SUPPORTS,
  'not-if': NOT_IF_SUPPORTS,
  'color-mix-3': COLOR_MIX_3_SUPPORTS,
  'not-color-mix-3': NOT_COLOR_MIX_3_SUPPORTS,
});

const SINGLE_CALL_OPS = new Set(['min', 'max', 'clamp', 'abs', 'sign', 'sqrt', 'hypot', 'pow', 'exp', 'log', 'round', 'roundDown', 'roundToZero', 'mod', 'sin', 'cos', 'atan2']);

// Format a numeric DAG expression inside CSS calc() context (bare=true omits outer calc() when already inside math).
export function emitNumExpr(dag, id, refOf, { topChannel = false } = {}) {
  const ref = refOf(id);
  if (ref) return ref;
  const n = dag.nodes[id];
  switch (n.op) {
    case 'num': return fmtDagNum(n.val, n.type.minSf);
    case 'ch': return n.name;
    case 'zeroNone': return topChannel ? `calc(${n.name} + 0)` : `(${n.name} + 0)`;
    case 'raw': return n.cssExpr;
    case 'input': {
      const fb = n.fallback !== null ? `, ${emitNumExpr(dag, n.fallback, refOf)}` : n.defaultVal !== null ? `, ${n.defaultVal}` : '';
      return `var(${n.name}${fb})`;
    }
    case 'pin': return emitNumExpr(dag, n.src, refOf, { topChannel });
    case 'op': {
      const a = n.args;
      if (SINGLE_CALL_OPS.has(n.name)) {
        if (n.name === 'roundDown') {
          const step = a[1] !== undefined ? `, ${emitNumExpr(dag, a[1], refOf)}` : ', 1';
          return `round(down, ${emitNumExpr(dag, a[0], refOf)}${step})`;
        }
        if (n.name === 'roundToZero') {
          return `round(to-zero, ${emitNumExpr(dag, a[0], refOf)})`;
        }
        return `${n.name}(${a.map((x) => emitNumExpr(dag, x, refOf)).join(', ')})`;
      }
      let inner;
      if (n.name === 'neg') inner = `-1 * ${wrapFactor(dag, a[0], refOf)}`;
      else if (n.name === 'add') {
        // Flatten direct child add nodes to eliminate redundant calc() AST parens (WebKit +105% on extra parens).
        const flat = [];
        const pushAdd = (x) => {
          const xn = dag.nodes[x];
          if (!refOf(x) && xn.op === 'op' && xn.name === 'add') {
            for (const c of xn.args) pushAdd(c);
          } else flat.push(x);
        };
        for (const x of a) pushAdd(x);
        // Collapse Euclidean sums of 2-3 squares `u^2 + v^2 (+ w^2)` into `pow(hypot(u, v[, w]), 2)`
        // (Dynamo measured 23-35% fewer instructions in Chrome/WebKit/Firefox vs sum of products).
        if (flat.length >= 2 && flat.length <= 3) {
          const bases = flat.map((x) => squareBaseId(dag, x, refOf));
          if (bases.every((b) => b !== null) && (flat.length === 3 || bases.some((b) => isCompoundNum(dag, b, refOf)))) {
            return `pow(hypot(${bases.map((b) => emitNumExpr(dag, b, refOf)).join(', ')}), 2)`;
          }
        }
        // Keep positive terms first so `add(neg(x), y)` emits `y - x` instead of `-1 * x + y`
        // (Dynamo measured 26-37% fewer instructions in Chrome/WebKit and 13% in Firefox).
        if (flat.length > 1 && isNegTerm(dag, flat[0], refOf)) {
          const posIdx = flat.findIndex((x) => !isNegTerm(dag, x, refOf));
          if (posIdx > 0) flat.unshift(...flat.splice(posIdx, 1));
        }
        inner = flat.map((x, i) => {
          const xn = dag.nodes[x];
          if (i > 0 && !refOf(x)) {
            if (xn.op === 'op' && xn.name === 'neg') return ` - ${wrapFactor(dag, xn.args[0], refOf)}`;
            if (xn.op === 'num' && xn.val < 0) return ` - ${fmtDagNum(-xn.val, xn.type.minSf)}`;
            if (xn.op === 'op' && xn.name === 'mul' && xn.args.length >= 2 && !refOf(xn.args[0])) {
              const c0 = dag.nodes[xn.args[0]];
              if (c0.op === 'num' && c0.val < 0) {
                const rest = emitMulFactors(dag, xn.args.slice(1), refOf);
                return c0.val === -1 ? ` - ${rest}` : ` - ${fmtDagNum(-c0.val, c0.type.minSf)} * ${rest}`;
              }
            }
          }
          return (i > 0 ? ' + ' : '') + emitNumExpr(dag, x, refOf);
        }).join('');
      } else if (n.name === 'sub') {
        inner = `${emitNumExpr(dag, a[0], refOf)} - ${wrapSubRhs(dag, a[1], refOf)}`;
      } else if (n.name === 'mul') {
        // Collapse repeated compound factors `E * E` -> `pow(E, 2)` (Dynamo: 30-36% faster across all 3 engines).
        if (a.length === 2 && a[0] === a[1] && isCompoundNum(dag, a[0], refOf)) {
          return `pow(${emitNumExpr(dag, a[0], refOf)}, 2)`;
        }
        if (a.length === 3 && a[0] === a[1] && a[1] === a[2] && isCompoundNum(dag, a[0], refOf)) {
          return `pow(${emitNumExpr(dag, a[0], refOf)}, 3)`;
        }
        inner = emitMulFactors(dag, a, refOf);
      } else if (n.name === 'div') {
        inner = `${wrapFactor(dag, a[0], refOf)} / ${wrapDivRhs(dag, a[1], refOf)}`;
      } else {
        throw new Error(`lower-class: unsupported arith op "${n.name}"`);
      }
      return topChannel ? `calc(${inner})` : inner;
    }
    case 'select': {
      // Branch-level media/style select lowered via local var (handled by caller); fallback for inline Chrome if()
      const wrapVal = (vid) => {
        const s = emitNumExpr(dag, vid, refOf);
        return isAddSub(dag, vid, refOf) ? `(${s})` : s;
      };
      const parts = n.branches.map((b) => {
        const cond = b.cond.kind === 'media' ? `media(${b.cond.query})`
          : b.cond.kind === 'style' ? (b.cond.value === undefined ? `style(${b.cond.prop})` : `style(${b.cond.prop}: ${b.cond.value})`)
          : '';
        return `${cond}: ${wrapVal(b.value)}`;
      });
      return `if(${parts.join('; ')}; else: ${wrapVal(n.fallback)})`;
    }
    default:
      throw new Error(`lower-class: unexpected num node op "${n.op}" (#${id})`);
  }
}

function isCompoundNum(dag, id, refOf) {
  if (refOf(id)) return false;
  return dag.nodes[id].op === 'op';
}
function isNegTerm(dag, id, refOf) {
  if (refOf(id)) return false;
  const n = dag.nodes[id];
  if (n.op === 'op' && n.name === 'neg') return true;
  if (n.op === 'op' && n.name === 'mul' && n.args.length >= 2 && !refOf(n.args[0])) {
    const c0 = dag.nodes[n.args[0]];
    if (c0.op === 'num' && c0.val === -1) return true;
  }
  return false;
}
function squareBaseId(dag, id, refOf) {
  if (refOf(id)) return null;
  const n = dag.nodes[id];
  if (n.op === 'op' && n.name === 'mul' && n.args.length === 2 && n.args[0] === n.args[1]) return n.args[0];
  if (n.op === 'op' && n.name === 'pow' && n.args.length === 2 && !refOf(n.args[1])) {
    const p = dag.nodes[n.args[1]];
    if (p.op === 'num' && p.val === 2) return n.args[0];
  }
  return null;
}
function emitMulFactors(dag, args, refOf) {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    let run = 1;
    while (i + run < args.length && args[i + run] === args[i] && isCompoundNum(dag, args[i], refOf)) run++;
    if (run >= 2) {
      out.push(`pow(${emitNumExpr(dag, args[i], refOf)}, ${run})`);
      i += run - 1;
    } else {
      out.push(wrapFactor(dag, args[i], refOf));
    }
  }
  return out.join(' * ');
}

function isAddSub(dag, id, refOf) {
  if (refOf(id)) return false;
  const n = dag.nodes[id];
  if (n.op !== 'op') return false;
  if (n.name === 'sub') return true;
  if (n.name === 'add') {
    if (n.args.length >= 2 && n.args.length <= 3) {
      const bases = n.args.map((x) => squareBaseId(dag, x, refOf));
      if (bases.every((b) => b !== null) && (n.args.length === 3 || bases.some((b) => isCompoundNum(dag, b, refOf)))) return false;
    }
    return true;
  }
  return false;
}
function isMulDiv(dag, id, refOf) {
  if (refOf(id)) return false;
  const n = dag.nodes[id];
  if (n.op !== 'op') return false;
  if (n.name === 'mul' && ((n.args.length === 2 && n.args[0] === n.args[1]) || (n.args.length === 3 && n.args[0] === n.args[1] && n.args[1] === n.args[2])) && isCompoundNum(dag, n.args[0], refOf)) {
    return false;
  }
  return n.name === 'mul' || n.name === 'div' || n.name === 'neg';
}
function wrapFactor(dag, id, refOf) {
  const s = emitNumExpr(dag, id, refOf);
  return isAddSub(dag, id, refOf) ? `(${s})` : s;
}
function wrapSubRhs(dag, id, refOf) {
  const s = emitNumExpr(dag, id, refOf);
  return isAddSub(dag, id, refOf) ? `(${s})` : s;
}
function wrapDivRhs(dag, id, refOf) {
  const s = emitNumExpr(dag, id, refOf);
  return isAddSub(dag, id, refOf) || isMulDiv(dag, id, refOf) ? `(${s})` : s;
}

// Cartesian spaces only: cylindrical spaces (oklch/lch/hsl/hwb) avoid a float32 polar round-trip under alpha(from),
// which causes a 0.0004 deg hue drift between class <color> registers and untyped @function locals in Blink.
const IDENTITY_CHANNELS = Object.freeze({
  'srgb': 'r g b', 'srgb-linear': 'r g b', 'display-p3': 'r g b', 'display-p3-linear': 'r g b',
  'a98-rgb': 'r g b', 'prophoto-rgb': 'r g b', 'rec2020': 'r g b',
  'xyz': 'x y z', 'xyz-d65': 'x y z', 'xyz-d50': 'x y z',
  'lab': 'l a b', 'oklab': 'l a b',
});
const normSpace = (s) => (s === 'xyz-d65' ? 'xyz' : s);
function usesOnlyAlphaChannel(dag, id, seen = new Set()) {
  if (id === null || id === undefined || seen.has(id)) return true;
  seen.add(id);
  const n = dag.nodes[id];
  if (!n) return true;
  if (n.op === 'ch') return n.name === 'alpha';
  if (n.op === 'op') return n.args.every((a) => usesOnlyAlphaChannel(dag, a, seen));
  if (n.op === 'pin') return usesOnlyAlphaChannel(dag, n.src, seen);
  if (n.op === 'select') return usesOnlyAlphaChannel(dag, n.fallback, seen) && n.branches.every((b) => usesOnlyAlphaChannel(dag, b.value, seen));
  return n.op === 'num' || n.op === 'input' || n.op === 'kw';
}

export function emitColorOrAny(dag, id, refOf, { topExpr = false, opaqueBarriers = null, relMacros = null, relCounts = null, tupleAlpha = false, allowAlphaFrom = false } = {}) {
  const ref = refOf(id);
  if (ref) return ref;
  const n = dag.nodes[id];
  if (n.type.kind === 'num') return emitNumExpr(dag, id, refOf, { topChannel: topExpr });
  const subOpts = { opaqueBarriers, relMacros, relCounts, tupleAlpha, allowAlphaFrom };
  switch (n.op) {
    case 'kw': return n.val;
    case 'input': {
      const fb = n.fallback !== null ? `, ${emitColorOrAny(dag, n.fallback, refOf, subOpts)}` : n.defaultVal !== null ? `, ${n.defaultVal}` : '';
      return `var(${n.name}${fb})`;
    }
    case 'pin': return emitColorOrAny(dag, n.src, refOf, { topExpr, ...subOpts });
    case 'guardNoneHue': return emitColorOrAny(dag, n.src, refOf, { topExpr, ...subOpts });
    case 'color': {
      const chs = n.channels.map((c) => (c === null ? 'none' : emitNumExpr(dag, c, refOf, { topChannel: true }))).join(' ');
      const aNode = n.alpha !== null ? dag.nodes[n.alpha] : null;
      const omitAlpha = aNode && aNode.op === 'num' && aNode.val === 1;
      const alPart = omitAlpha ? '' : ` / ${n.alpha === null ? 'none' : emitNumExpr(dag, n.alpha, refOf, { topChannel: true })}`;
      const sp = n.space === 'xyz-d65' ? 'xyz' : n.space;
      return FUNC_SPACES.has(n.space) ? `${n.space}(${chs}${alPart})` : `color(${sp} ${chs}${alPart})`;
    }
    case 'rel': {
      const srcStr = emitColorOrAny(dag, n.src, refOf, subOpts);
      const chs = n.channels.map((c) => (c === null ? 'none' : emitNumExpr(dag, c, refOf, { topChannel: true }))).join(' ');
      const aNode = n.alpha !== null ? dag.nodes[n.alpha] : null;
      // Do NOT omit `/ 1` when `src` is a registered `<color>` barrier whose initial-value is `transparent` (alpha = 0),
      // otherwise IACVT fallback leaks alpha=0 through `color(from var(--barrier) ...)` instead of forcing alpha=1!
      const srcOpaqueSafe = dag.nodes[n.src]?.type?.alpha === 'opaque'
        && (!opaqueBarriers || opaqueBarriers.has(n.src));
      const omitAlpha = (aNode && aNode.op === 'ch' && aNode.name === 'alpha')
        || (aNode && aNode.op === 'num' && aNode.val === 1 && srcOpaqueSafe);
      const alPart = omitAlpha ? '' : ` / ${n.alpha === null ? 'none' : emitNumExpr(dag, n.alpha, refOf, { topChannel: true })}`;
      // CSS Color 5 alpha(from src / a) skips color-space conversion in Blink, WebKit, and Firefox (1.10x-1.26x faster)
      // when channels are identity and src is already statically in the exact same color space.
      if (allowAlphaFrom && !omitAlpha && usesOnlyAlphaChannel(dag, n.alpha)) {
        const srcNode = dag.nodes[n.src];
        const sameStaticSpace = typeof n.space === 'string'
          && IDENTITY_CHANNELS[n.space] === chs
          && srcNode?.type?.space && normSpace(srcNode.type.space) === normSpace(n.space)
          && srcNode.op !== 'input' && srcNode.initial == null;
        const sameDynSpace = typeof n.space === 'number'
          && chs === 'r g b'
          && srcNode && (srcNode.op === 'rel' || srcNode.op === 'mix') && srcNode.space === n.space
          && srcNode.initial == null;
        if (sameStaticSpace || sameDynSpace) {
          return `alpha(from ${srcStr}${alPart})`;
        }
      }
      if (typeof n.space === 'number') {
        const spStr = emitColorOrAny(dag, n.space, refOf, subOpts);
        return `color(from ${srcStr} ${spStr} ${chs}${alPart})`;
      }
      const sp = n.space === 'xyz-d65' ? 'xyz' : n.space;
      const isFunc = FUNC_SPACES.has(n.space);
      // LUT vertices share the entire transform, including the luma in alpha.
      const body = (isFunc ? chs : `${sp} ${chs}`) + (tupleAlpha ? alPart : '');
      const suffix = tupleAlpha ? '' : alPart;
      if (relCounts && body.length >= 24) {
        relCounts.set(body, (relCounts.get(body) ?? 0) + 1);
      }
      const macroVar = relMacros?.get(body);
      if (macroVar) {
        return isFunc ? `${n.space}(from ${srcStr} var(${macroVar})${suffix})` : `color(from ${srcStr} var(${macroVar})${suffix})`;
      }
      return isFunc
        ? `${n.space}(from ${srcStr} ${body}${suffix})`
        : `color(from ${srcStr} ${body}${suffix})`;
    }
    case 'mix': {
      const sp = typeof n.space === 'number' ? emitColorOrAny(dag, n.space, refOf, subOpts) : (n.space === 'xyz-d65' ? 'xyz' : n.space);
      const hue = n.hue ? ` ${n.hue} hue` : '';
      const aStr = emitColorOrAny(dag, n.a, refOf, subOpts);
      const bStr = emitColorOrAny(dag, n.b, refOf, subOpts);
      const fmtPct = (pid) => {
        if (pid === null) return '';
        const pn = dag.nodes[pid];
        if (!refOf(pid) && pn.op === 'num') return ` ${fmtDagNum(pn.val * 100, pn.type.minSf)}%`;
        return ` calc(${emitNumExpr(dag, pid, refOf)} * 100%)`;
      };
      const aHalf = n.pA === null || (!refOf(n.pA) && dag.nodes[n.pA].op === 'num' && dag.nodes[n.pA].val === 0.5);
      const bHalf = n.pB === null || (!refOf(n.pB) && dag.nodes[n.pB].op === 'num' && dag.nodes[n.pB].val === 0.5);
      const pA = (aHalf && bHalf) ? '' : fmtPct(n.pA);
      const pB = (aHalf && bHalf) ? '' : fmtPct(n.pB);
      return `color-mix(in ${sp}${hue}, ${aStr}${pA}, ${bStr}${pB})`;
    }
    case 'mixN': {
      const sp = typeof n.space === 'number' ? emitColorOrAny(dag, n.space, refOf, subOpts) : (n.space === 'xyz-d65' ? 'xyz' : n.space);
      const hue = n.hue ? ` ${n.hue} hue` : '';
      const parts = n.items.map((it) => {
        const c = emitColorOrAny(dag, it.color, refOf, subOpts);
        if (it.pct === null) return c;
        const pn = dag.nodes[it.pct];
        const p = (!refOf(it.pct) && pn.op === 'num')
          ? ` ${fmtDagNum(pn.val * 100, pn.type.minSf)}%`
          : ` calc(${emitNumExpr(dag, it.pct, refOf)} * 100%)`;
        return `${c}${p}`;
      });
      return `color-mix(in ${sp}${hue}, ${parts.join(', ')})`;
    }
    case 'alphaFn': {
      const s = emitColorOrAny(dag, n.src, refOf, subOpts);
      const al = n.alpha === null ? 'none' : emitNumExpr(dag, n.alpha, refOf, { topChannel: true });
      return `alpha(from ${s} / ${al})`;
    }
    case 'lightDark':
      return `light-dark(${emitColorOrAny(dag, n.a, refOf, subOpts)}, ${emitColorOrAny(dag, n.b, refOf, subOpts)})`;
    case 'raw':
      return n.cssExpr;
    case 'list':
      return n.items.map((x) => emitColorOrAny(dag, x, refOf, subOpts)).join(', ');
    case 'select': {
      const parts = n.branches.map((b) => {
        const cond = b.cond.kind === 'media' ? `media(${b.cond.query})`
          : b.cond.kind === 'style' ? (b.cond.value === undefined ? `style(${b.cond.prop})` : `style(${b.cond.prop}: ${b.cond.value})`)
          : '';
        return `${cond}: ${emitColorOrAny(dag, b.value, refOf, subOpts)}`;
      });
      return `if(${parts.join('; ')}; else: ${emitColorOrAny(dag, n.fallback, refOf, subOpts)})`;
    }
    default:
      throw new Error(`lower-class: unexpected node op "${n.op}" (#${id})`);
  }
}

// Inside the Q3 branch the source already reads as grey, so the hop needs no oklab chroma gate of its own: the
// oklch reading where it has chroma, else the lch one. The source takes a fixed alpha of 2^-30 beside the hop's q3
// (0 or 1), which selects the source at q3 = 0 and the hop at q3 = 1: one Q3 test, where `1 - q3` beside `q3` read
// it twice. 1 + 2^-30 is 1 in float32, where WebKit mixes, so the chosen side comes out bit-exact (1e-6 moved it by
// 8 ulp: 1e-4 of a hue degree at chroma .03, test/functions-check.mjs against the unguarded @function).
// calc(h) is what turns a none hue into 0 (a bare h keeps it none); each reading greys the other space's none hue
// (WebKit 27.2: oklch(.7 .15 none) and lch(50 30 none) both come out right only with both readings).
// The small alpha is 2^-30, a power of two, so multiplying by it and dividing it back out is exact in float32 (1e-9
// rounded twice, and cam16-fit moved 2.1e-4 near black). It is written 1 / max(2^30, a channel): WebKit prints a color
// it has not resolved (one built from currentColor, in a registered property) with six decimals, where a plain 9.3e-10
// is 0 and the mix of two zero alphas is black.
const WEBKIT_TINY = (ch) => `calc(1 / max(1073741824, ${ch}))`;
const WEBKIT_GREY_HOP = (src) =>
  `color-mix(in oklab, oklch(from ${src} l c calc(h) / sign(c - .000001)), lch(from ${src} l c calc(h) / ${WEBKIT_TINY('l')}))`;
// WebKit Q3 none-hue guard for a part that reads the input in oklab and sets its own alpha after: the source where
// it converts with oklab chroma, else the grey hop, by the same fixed 2^-30 alpha beside the source's 0-or-1 chroma
// gate. A chromatic source comes out exact; the alpha that comes out is not the source's.
const WEBKIT_NONE_HUE_HOP = (src) =>
  `color-mix(in oklab, oklab(from ${src} l a b / sign(hypot(a, b) - .000001)), oklab(from ${WEBKIT_GREY_HOP(src)} l a b / ${WEBKIT_TINY('l')}))`;
// An in-gamut grey: r, g and b within 1e-5 of each other and r within [0, 1] to 1e-5. Read as an alpha, so the -1 of
// sign() clamps to 0 there with no max(0, ...) of its own.
const WEBKIT_IS_Q3 = 'sign(1e-5 - max(abs(r - g), abs(g - b), abs(r - .5) - .5))';
// In xyz the color skips the trip through srgb-linear, which cost a near-black imaginary color the digits cam16-fit needs
// (2.1e-4 from its @function). The Q3 test reads r, g and b, so its alpha hops into xyz: none stays none inside one space only.
// The color comes with its alpha held to half and up, where no mix can lose its channels; this puts the alpha back.
const WEBKIT_KEPT = (kept, sp) => `color(from ${kept} ${sp} ${sp.startsWith('xyz') ? 'x y z' : 'r g b'} / calc(2 * alpha - 1))`;
// Comparing the input itself to a reconstruction misses unresolved color-mix()s.
// Compare just the converted grey flag. WebKit can then skip both polar reads
// for chromatic colors. Keep the input alpha separately for linear readers.
export const hueFlag = src => `color(from ${src} srgb-linear 0 0 0 / ${WEBKIT_IS_Q3})`;
export function repairGray(src, linear = false, flagVar = '--gamut--res') {
  const hop = WEBKIT_GREY_HOP(src);
  const gray = linear ? WEBKIT_KEPT(`color-mix(in srgb-linear, color(from ${hop} srgb-linear r g b / none), color(from ${src} srgb-linear none none none / calc(.5 + .5 * alpha)))`, 'srgb-linear') : hop;
  return `if(style(${flagVar}: color(srgb-linear 0 0 0)): ${gray}; else: ${src})`;
}
const WEBKIT_SAFE_GUARD = (src, q3Var, preserveAlpha, sp, raw = false) => {
  const test = q3Var ? `var(${q3Var})` : WEBKIT_IS_Q3;
  const hop = WEBKIT_GREY_HOP(src), xyz = sp.startsWith('xyz'), ch = xyz ? 'x y z' : 'r g b';
  const q3 = xyz ? `color(from color(from ${src} srgb-linear none none none / ${test}) ${sp} none none none / alpha)` : `color(from ${src} ${sp} none none none / ${test})`;
  const mix = `color-mix(in ${sp}, color(from ${src} ${sp} ${ch} / ${WEBKIT_TINY(ch[0])}), color-mix(in ${sp}, color(from ${hop} ${sp} ${ch} / none), ${q3}))`;
  if (!preserveAlpha) return `color(from ${mix} ${sp} ${ch} / 1)`;
  const kept = `color-mix(in ${sp}, color(from ${mix} ${sp} ${ch} / none), color(from ${src} ${sp} none none none / calc(.5 + .5 * alpha)))`;
  return raw ? kept : WEBKIT_KEPT(kept, sp);
};

// A pre-parsed currentColor tree cannot query the class's registered
// neutral flag. Use the original branch-free repair.
export const inlineOpaqueHue = src =>
  WEBKIT_SAFE_GUARD(src, null, false, 'srgb');
export const inlineAlphaHue = src =>
  WEBKIT_SAFE_GUARD(src, null, true, 'xyz-d65');

function sortDecls(decls) {
  return [...decls].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

// Deterministic 52-bit hash for content-addressed SSA local & macro naming across parts in a bundle.
function hashExpr(str) {
  let h1 = 0xdeadbeef ^ str.length, h2 = 0x41c6ce57 ^ str.length;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

function formatRule(selector, decls) {
  if (!decls.length) return '';
  const body = sortDecls(decls).map((d) => `${d.name}: ${d.expr};`).join(' ');
  return `${selector} { ${body} }`;
}

/**
 * Lower a scheduled DAG into pure-CSS class rules (`@property`, base rules, `@media`, `@supports`, `@container`).
 * @param {import('./ir.mjs').Dag} dag
 * @param {ReturnType<import('./schedule.mjs').scheduleDag>} sched
 * @param {object} opts { selector, prefix, publicRegisters, extraRegisters, extraRules, targetDispatchCss }
 */
export function lowerClass(dag, sched, opts = {}) {
  const selector = opts.selector ?? `.${dag.name}`;
  const prefix = opts.prefix ?? `--gamut--dg-${dag.name.replace(/[^a-z0-9]/g, '')}-`;
  const publicRegs = opts.publicRegisters ?? [];

  // Assign deterministic private names to:
  //   1. Scheduled @property barriers (`sched.barriers`)
  //   2. `guardNoneHue` nodes (emitted as base + NOT_ALPHA_SUPPORTS override)
  //   3. `select` nodes with `media` branches (emitted as base + `@media` overrides — works in all 3 engines!)
  //   4. High-fan-out unregistered locals (fanOut >= 2, non-trivial, channel-free — keeps CSS compact while preserving f64!)
  const varName = new Map();
  const isRegistered = new Set();
  const regDecls = [];
  let bIdx = 0, uIdx = 0, gIdx = 0, sIdx = 0;

  const opaqueBarriers = new Set();
  for (const id of sched.orderedBarriers) {
    const n = dag.nodes[id];
    const hint = n.op === 'pin' && n.name ? n.name : null;
    const nm = hint ? (hint.startsWith('--') ? hint : `${prefix}${hint}`) : `${prefix}b${bIdx++}`;
    varName.set(id, nm);
    isRegistered.add(id);
    const syn = n.type.kind === 'color' ? '<color>' : n.type.kind === 'num' ? '<number>' : '*';
    // readable-text reads only the channels of its background: transparent's are black's, and fit a bank slot
    const ini = (n.op === 'pin' && n.initial != null && n.reason !== 'fl5-bg-black')
      ? String(n.initial)
      : (syn === '<color>' ? 'transparent' : syn === '<number>' ? '0' : 'initial');
    if (syn === '<color>' && ini !== 'transparent') opaqueBarriers.add(id);
    regDecls.push({ name: nm, syntax: syn, inherits: false, initial: ini });
  }
  // Any non-registered node with `alpha === 'opaque'` is safe to omit `/ 1` on downstream `rel` nodes.
  for (let i = 0; i < dag.nodes.length; i++) {
    if (!isRegistered.has(i) && dag.nodes[i].type.alpha === 'opaque') opaqueBarriers.add(i);
  }

  const guardNodes = [];
  const mediaSelectNodes = [];
  const readbackNodes = [];
  const unregLocalNodes = [];
  const rootSet = new Set(dag.outputs.values());

  // Reference resolver: returns `var(--name)` for any named node other than the one currently being emitted.
  // Note: NEVER emits `, 0` fallback on any registered `<color>` property (WebKit safety by construction!).
  const mkRef = (selfId) => (id) => {
    if (id === selfId) return null;
    const nm = varName.get(id);
    return nm ? `var(${nm})` : null;
  };

  // Compute nodes reachable outside `supports: 'if'` branches so `style`-selects used on the
  // cross-engine path lower to base + `@supports not (if) { @container style(...) }` + `@supports (if) { if(...) }`
  // instead of leaking bare Chrome-only `if()` into WebKit/Firefox!
  const outsideIf = new Set();
  const markOutsideIf = (id) => {
    if (id === null || id === undefined || outsideIf.has(id)) return;
    outsideIf.add(id);
    const n = dag.nodes[id];
    if (n.op === 'select' && n.branches.every((b) => b.cond.kind === 'supports')) {
      for (const b of n.branches) {
        if (b.cond.feature !== 'if') markOutsideIf(b.value);
      }
      markOutsideIf(n.fallback);
      return;
    }
    for (const c of childIds(n)) markOutsideIf(c);
  };
  for (const outId of dag.outputs.values()) markOutsideIf(outId);
  for (const mod of dag.modifiers) for (const decl of mod.decls) markOutsideIf(decl.node);

  const isStyleSelect = (n) => n.op === 'select' && n.branches.every((b) => b.cond.kind === 'style');
  const caPrefix = opts.contentAddress ? (typeof opts.contentAddress === 'string' ? opts.contentAddress : prefix) : null;
  const caExprs = new Map(); // name -> expr (collision guard)
  const allocCaName = (kind, expr, fallbackFn) => {
    if (!caPrefix) return fallbackFn();
    const nm = `${caPrefix}${kind}${hashExpr(expr)}`;
    const prev = caExprs.get(nm);
    if (prev !== undefined && prev !== expr) return fallbackFn();
    caExprs.set(nm, expr);
    return nm;
  };

  for (const id of sched.postOrder) {
    const n = dag.nodes[id];
    if (n.op === 'guardNoneHue') {
      if (!varName.has(id)) varName.set(id, `${prefix}qg${gIdx++}`);
      guardNodes.push(id);
    } else if (n.op === 'select' && (n.branches.every((b) => b.cond.kind === 'media') || n.branches.every((b) => b.cond.kind === 'supports'))) {
      if (!varName.has(id)) varName.set(id, `${prefix}m${sIdx++}`);
      mediaSelectNodes.push(id);
    } else if (isStyleSelect(n) && outsideIf.has(id)) {
      if (!varName.has(id)) {
        const refOf = mkRef(id);
        const sig = `${n.branches.map((b) => `${b.cond.prop}=${b.cond.value ?? ''}:${emitColorOrAny(dag, b.value, refOf, { topExpr: true })}`).join('|')}|else:${emitColorOrAny(dag, n.fallback, refOf, { topExpr: true })}`;
        varName.set(id, allocCaName('s', sig, () => `${prefix}st${sIdx++}`));
      }
    } else if (n.op === 'readback') {
      readbackNodes.push(id);
    } else if (
      !varName.has(id) && !rootSet.has(id)
      && (sched.fanOut.get(id) ?? 0) >= (caPrefix ? 1 : 2)
      && n.op !== 'input' && n.op !== 'num' && n.op !== 'kw' && n.op !== 'ch' && n.op !== 'pin'
    ) {
      const fo = sched.fanOut.get(id) ?? 0;
      const isRelCh = usesRelativeChannel(dag, id);
      if (!isRelCh || (fo >= 2 && n.type.kind === 'num')) {
        const probe = emitColorOrAny(dag, id, mkRef(id), { topExpr: true });
        const hasHeavyMath = !isRelCh && n.type.kind === 'num' && (n.op === 'pow' || n.op === 'exp' || n.op === 'log' || /\b(?:pow|exp|log)\(/.test(probe));
        const refCost = prefix.length + 8;
        const minSavings = isRelCh ? 24 : 8;
        if (hasHeavyMath || (dag.sharePow && fo >= 3 && /^pow\(/.test(probe)) || (fo >= 2 && (fo - 1) * probe.length > refCost * (fo + 1) + minSavings)) {
          varName.set(id, allocCaName('h', probe, () => `${prefix}u${uIdx++}`));
          unregLocalNodes.push(id);
        }
      }
    }
  }

  // Dry-run count of repeated `rel` channel tuples (`<sp> <chs><alPart>`) across main-selector declarations
  // (and same-element modifiers) so repeated 3-channel relative-color transforms hoist into zero-cost
  // unregistered CSS macros (`--gamut--<pfx>rmN`, guaranteed distinct from any part's own `--gamut--*-rN` vars).
  const emitOrder = sched.postOrder.filter((id) => varName.has(id));
  const selParts = new Set(selector.split(',').map((s) => s.trim()));
  const firstSel = selector.split(',')[0].trim();
  const isSameElMod = (modSel) => !/[\s>]|:has\(/.test(modSel.trim().replace(/,\s*/g, ','));
  const relCounts = new Map();
  const allowAlphaFrom = opts.allowAlphaFrom ?? true;
  const countOpts = { topExpr: true, opaqueBarriers, relCounts, tupleAlpha: opts.tupleAlpha, allowAlphaFrom };
  for (const id of emitOrder) {
    const n = dag.nodes[id];
    const refOf = mkRef(id);
    if (n.op === 'guardNoneHue') emitColorOrAny(dag, n.src, refOf, countOpts);
    else if (n.op === 'select') {
      emitColorOrAny(dag, n.fallback, refOf, countOpts);
      for (const b of n.branches) emitColorOrAny(dag, b.value, refOf, countOpts);
    } else emitColorOrAny(dag, n.op === 'pin' ? n.src : id, refOf, countOpts);
  }
  for (const [, outId] of dag.outputs) {
    const outNode = dag.nodes[outId];
    if (outNode.op === 'readback') {
      emitColorOrAny(dag, outNode.onTrue, mkRef(outId), countOpts);
      emitColorOrAny(dag, outNode.onFalse, mkRef(outId), countOpts);
    } else emitColorOrAny(dag, outId, mkRef(-1), countOpts);
  }
  for (const mod of dag.modifiers) {
    if (!isSameElMod(mod.selector)) continue;
    for (const { node } of mod.decls) emitColorOrAny(dag, node, mkRef(-1), countOpts);
  }
  if (opts.collectRelCounts) {
    for (const [body, cnt] of relCounts) {
      if (!body.includes('var(--gamut--')) {
        opts.collectRelCounts.set(body, (opts.collectRelCounts.get(body) ?? 0) + cnt);
        if (opts.collectRelOwners) {
          let set = opts.collectRelOwners.get(body);
          if (!set) opts.collectRelOwners.set(body, set = new Set());
          set.add(selector);
        }
      }
    }
    return { relCounts };
  }
  const relMacros = new Map();
  const baseDecls = [];
  let rIdx = 0;
  for (const [body, cnt] of relCounts) {
    const sharedName = opts.sharedRelMacros?.get(body);
    if (sharedName) {
      relMacros.set(body, sharedName);
      continue;
    }
    const refLen = prefix.length + 8;
    const hasHeavy = /\b(?:pow|exp|log)\(/.test(body);
    if (cnt >= 2 && (hasHeavy || (cnt - 1) * body.length > refLen * (cnt + 1) + 12)) {
      // Both palettes can reuse the same channel tuple even at different loop depths.
      const sequential = () => `${prefix}rm${rIdx++}`;
      const mName = opts.sharedRelMacros ? allocCaName('rm', body, sequential) : sequential();
      relMacros.set(body, mName);
      baseDecls.push({ name: mName, expr: body });
    }
  }
  const emitOpts = { topExpr: true, opaqueBarriers, relMacros, tupleAlpha: opts.tupleAlpha, allowAlphaFrom };

  const webkitDecls = [];
  const mediaBlocks = new Map(); // query -> decl[]
  const supportsBlocks = new Map(); // atRule -> decl[]
  // Unsupported engines leave the private property unset and use the full curve.
  const optional = dag.meta.optionalColors;
  const skipColor = prefix + 'skip';
  if (optional) {
    const signal = varName.get(optional.signal);
    if (!signal) throw Error('Optional color computation needs a registered control');
    supportsBlocks.set(IF_SUPPORTS, [{ name: skipColor, expr: `if(style(${signal}: 0): initial; else: black)` }]);
  }
  const styleContainerBlocks = new Map(); // cond -> decl[]
  const ifDecls = [];

  // Emit named intermediates in topological order
  const emitted = new Set();
  const styleContainerOnly = opts.styleSelectMode === 'container-only';
  const topContainerBlocks = [];
  const containerBlocks = [];
  for (const id of emitOrder) {
    if (emitted.has(id)) continue;
    emitted.add(id);
    const n = dag.nodes[id];
    const nm = varName.get(id);
    const refOf = mkRef(id);

    if (n.op === 'guardNoneHue') {
      const srcExpr = emitColorOrAny(dag, n.src, refOf, emitOpts);
      if (opts.sharedHue) {
        regDecls.push({ name: '--gamut--res', syntax: '<color>', inherits: false, initial: 'transparent' });
        baseDecls.push({ name: nm, expr: `var(${opts.sharedHue}, ${srcExpr})` });
        continue; // The bundle emits the repair once for all its readers.
      }
      baseDecls.push({ name: nm, expr: srcExpr });
      if (opts.hueRegister) {
        const { name, source } = opts.hueRegister;
        regDecls.push({ name, syntax: '<color>', inherits: false, initial: 'transparent' });
        const guard = `${IF_SUPPORTS} and ${APPLE_SYSTEM_FONT}`;
        const raw = `${prefix}raw`;
        const rules = supportsBlocks.get(guard) ?? [];
        const fixed = repairGray(`var(${raw})`, Boolean(n.preserveAlpha), name);
        // Drop the powerless hue of an achromatic input before screen-edge reads it.
        rules.push({ name, expr: hueFlag(source) }, { name: raw, expr: srcExpr },
          { name: nm, expr: opts.hueRegister.normalizeLab ? `oklab(from ${fixed} l a b / 1)` : fixed });
        if (opts.hueRegister.opaqueFallback) {
          // Safari can support alpha() before if(). Keep the branch-free
          // repair scoped to Safari without if() so Chrome, Firefox, and
          // if()-capable WebKit never cascade or hoist it into base rules.
          supportsBlocks.set(`@supports ${WEBKIT_WITHOUT_IF}`, [{ name: nm, expr: WEBKIT_NONE_HUE_HOP(srcExpr) }]);
        }
        supportsBlocks.set(guard, rules);
        continue;
      }
      // A guard read twice or more is computed into a register in the WebKit block and read from it: unregistered, its
      // text (four color functions and some 40 calc()s) was parsed once a read, in WebKit only (hdr-tone 1.76M to 3.79M
      // instructions against 0.2.1, color-extract 1.47x, zcam 1.27x; scripts/insn-gate.mjs). Chrome and Firefox never set
      // the register, so their sheets compute what they did.
      // (not in a part whose readers want the engine's own floats: WebKit keeps a registered <color> as 32-bit floats)
      // (nor in a part whose bundle lifts one guard shared by several parts and registers that one)
      const viaRegister = !dag.exactFloats && !dag.sharedGuard && (sched.fanOut.get(id) ?? 0) >= 2;
      // A register turns an input it can't read into its initial value, where the part has to stay invalid and leave the
      // parent's color (SPEC FL5): the input is mixed back in at 0%, unless the part also reads it outside the guard.
      const unread = !dag.nodes.some((m, i) => m.op !== 'guardNoneHue' && m.op !== 'input' && sched.fanOut.has(i) && childIds(m).includes(n.src));
      const held = viaRegister && unread && n.preserveHdr && n.preserveAlpha;
      const put = (expr, sp) => {
        if (!viaRegister) { webkitDecls.push({ name: nm, expr }); return; }
        const rn = `${nm}r`;
        regDecls.push({ name: rn, syntax: '<color>', inherits: false, initial: 'transparent' });
        webkitDecls.push({ name: rn, expr }, { name: nm, expr: !unread ? `var(${rn})`
          : held ? WEBKIT_KEPT(`color-mix(in ${sp}, var(${rn}), ${srcExpr} 0%)`, sp) : `color-mix(in ${sp}, var(${rn}), ${srcExpr} 0%)` });
      };
      if (!n.preserveHdr) {
        put(WEBKIT_NONE_HUE_HOP(srcExpr), 'oklab');
      } else {
        const q3Var = '--gamut--wq3';
        if (!webkitDecls.some((d) => d.name === q3Var)) {
          webkitDecls.push({ name: q3Var, expr: WEBKIT_IS_Q3 });
        }
        put(WEBKIT_SAFE_GUARD(srcExpr, q3Var, n.preserveAlpha, n.space, held), n.space);
      }
    } else if (n.op === 'select' && n.branches.every((b) => b.cond.kind === 'media')) {
      baseDecls.push({ name: nm, expr: emitColorOrAny(dag, n.fallback, refOf, emitOpts) });
      // Reverse branch order for CSS `@media` cascade (first-match in `if(media())` === last-match in `@media`).
      for (const b of [...n.branches].reverse()) {
        const list = mediaBlocks.get(b.cond.query) ?? [];
        list.push({ name: nm, expr: emitColorOrAny(dag, b.value, refOf, emitOpts) });
        mediaBlocks.set(b.cond.query, list);
      }
    } else if (n.op === 'select' && n.branches.every((b) => b.cond.kind === 'supports')) {
      baseDecls.push({ name: nm, expr: emitColorOrAny(dag, n.fallback, refOf, emitOpts) });
      for (const b of n.branches) {
        const at = SUPPORTS_MAP[b.cond.feature] ?? b.cond.feature;
        const list = supportsBlocks.get(at) ?? [];
        list.push({ name: nm, expr: emitColorOrAny(dag, b.value, refOf, emitOpts) });
        supportsBlocks.set(at, list);
      }
    } else if (isStyleSelect(n) && outsideIf.has(id)) {
      const fbExpr = emitColorOrAny(dag, n.fallback, refOf, emitOpts);
      baseDecls.push({ name: nm, expr: fbExpr });
      const ifParts = [];
      for (const b of n.branches) {
        const cond = b.cond.value === undefined ? `style(${b.cond.prop})` : `style(${b.cond.prop}: ${b.cond.value})`;
        const vExpr = emitColorOrAny(dag, b.value, refOf, emitOpts);
        const list = styleContainerBlocks.get(cond) ?? [];
        list.push({ name: nm, expr: vExpr });
        styleContainerBlocks.set(cond, list);
        if (!styleContainerOnly) ifParts.push(`${cond}: ${vExpr}`);
      }
      if (!styleContainerOnly) ifDecls.push({ name: nm, expr: `if(${ifParts.join('; ')}; else: ${fbExpr})` });
    } else {
      const targetId = n.op === 'pin' ? n.src : id;
      const expr = emitColorOrAny(dag, targetId, refOf, emitOpts);
      baseDecls.push({ name: nm, expr: optional?.nodes.has(id) ? `var(${skipColor}, ${expr})` : expr });
    }
  }

  // A projection that leaves the input unchanged can reuse its first
  // point before restoring alpha. Invalidate shared expressions as well.
  // Selecting the output alone still computes every registered color.
  // Engines without if() always evaluate the full search.
  let outputRef = mkRef(-1);
  if (dag.meta.projection) {
    const { first, input, solution, shared } = dag.meta.projection;
    // These three projections already share the exclusive --gamut-out bank.
    // Only the if() block writes the shared first point, on every matching element.
    const pass = '--gamut--gma-pass', run = prefix + 'run';
    let point = varName.get(first.id);
    const rules = supportsBlocks.get(IF_SUPPORTS) ?? [];
    if (!point) {
      const fNode = dag.nodes[first.id];
      const fSrc = fNode.op === 'pin' ? fNode.src : first.id;
      point = `${prefix}clip`;
      regDecls.push({ name: point, syntax: '<color>', inherits: false, initial: 'transparent' });
      rules.push({ name: point, expr: emitColorOrAny(dag, fSrc, outputRef, emitOpts) });
    }
    for (const node of shared) {
      const decl = baseDecls.find(({ name }) => name === varName.get(node.id));
      if (!decl) throw Error('Missing shared projection expression in ' + selector);
      decl.expr = `var(${run}) ${decl.expr}`;
    }
    baseDecls.push({ name: run, expr: '' });
    const target = emitColorOrAny(dag, input.id, outputRef, emitOpts);
    rules.push({ name: run, expr: `if(style(${pass}): initial; else: )` },
      { name: pass, expr: `if(style(${point}: ${target}): var(${point}); else: initial)` });
    supportsBlocks.set(IF_SUPPORTS, rules);
    const ref = outputRef, search = emitColorOrAny(dag, solution.id, ref, emitOpts);
    outputRef = id => id === solution.id ? `var(${pass}, ${search})` : ref(id);
  }

  // Each stop may independently bypass the boundary and both trials.
  // Guard all stored values, including the trial shared with easing.
  const trialPass = new Map();
  if (dag.meta.stops) {
    const rules = supportsBlocks.get(IF_SUPPORTS) ?? [];
    const stops = new Map();
    for (const [k, { reference, test, src, held, pair, trial, fit }] of dag.meta.stops.entries()) {
      const pass = prefix + 'pass' + k;
      const expr = emitColorOrAny(dag, test.id, outputRef, emitOpts);
      // With no if() support this private property has no writer at any depth.
      rules.push({ name: pass, expr: `if(style(${varName.get(reference.id)}: ${expr}): var(${varName.get(src.id)}); else: initial)` });
      for (const node of [held, pair]) {
        const decl = baseDecls.find(({ name }) => name === varName.get(node.id));
        if (!decl) throw Error('Missing gradient trial in ' + selector);
        decl.expr = `var(${pass}, ${decl.expr})`;
      }
      trialPass.set(trial, pass);
      stops.set(fit.id, `var(${pass}, ${emitColorOrAny(dag, fit.id, outputRef, emitOpts)})`);
    }
    supportsBlocks.set(IF_SUPPORTS, rules);
    const ref = outputRef;
    outputRef = id => stops.get(id) ?? ref(id);
  }

  // Emit public outputs
  for (const [cond, decls] of styleContainerBlocks) {
    const block = `@container ${cond} { ${formatRule(selector, decls)} }`;
    if (styleContainerOnly) topContainerBlocks.push(block);
    else containerBlocks.push(block);
  }
  for (const [outProp, outId] of dag.outputs) {
    const outNode = dag.nodes[outId];
    if (outNode.op === 'readback') {
      const colVar = varName.get(outNode.colorNode);
      const tExpr = emitColorOrAny(dag, outNode.onTrue, mkRef(outId), emitOpts);
      const fExpr = emitColorOrAny(dag, outNode.onFalse, mkRef(outId), emitOpts);
      ifDecls.push({ name: outProp, expr: `if(style(${colVar}: ${outNode.matchColor}): ${tExpr}; else: ${fExpr})` });
      containerBlocks.push(
        `${selector} > :not(${selector}) { ${outProp}: ${fExpr}; }\n`
        + `@container style(${colVar}: ${outNode.matchColor}) { ${selector} > :not(${selector}) { ${outProp}: ${tExpr}; } }`,
      );
    } else {
      const expr = emitColorOrAny(dag, outId, outputRef, emitOpts);
      const pass = trialPass.get(outProp);
      baseDecls.push({ name: outProp, expr: pass ? `var(${pass}, ${expr})` : expr });
    }
  }

  // Assemble clean CSS chunks
  const chunks = [];
  if (opts.targetDispatchCss) chunks.push(opts.targetDispatchCss);

  // @property rules
  const allRegs = [...publicRegs, ...(opts.extraRegisters ?? []), ...regDecls];
  const seenProp = new Set();
  for (const r of allRegs) {
    if (seenProp.has(r.name)) continue;
    seenProp.add(r.name);
    chunks.push(`@property ${r.name} { syntax: '${r.syntax}'; inherits: ${r.inherits ? 'true' : 'false'}; initial-value: ${r.initial}; }`);
  }

  // :root tokens
  if (dag.rootTokens.length) {
    const rDecls = dag.rootTokens.map(({ name, node }) => ({ name, expr: emitColorOrAny(dag, node, () => null, { topExpr: true }) }));
    chunks.push(formatRule(':root', rDecls));
  }

  // Main class rule
  chunks.push(formatRule(selector, baseDecls));

  // DAG-attached modifiers & keyframes
  for (const mod of dag.modifiers) {
    const mOpts = isSameElMod(mod.selector) ? emitOpts : { topExpr: true, opaqueBarriers, allowAlphaFrom };
    const mDecls = mod.decls.map(({ name, node }) => ({ name, expr: emitColorOrAny(dag, node, mkRef(-1), mOpts) }));
    chunks.push(formatRule(mod.selector, mDecls));
  }
  for (const kf of dag.keyframes) chunks.push(kf);

  // Extra rules / modifiers
  if (opts.extraRules) for (const r of opts.extraRules) chunks.push(r);

  // @media blocks (works across all 3 engines)
  for (const [query, decls] of mediaBlocks) {
    chunks.push(`@media ${query} {\n  ${formatRule(selector, decls)}\n}`);
  }

  // WebKit Q3 guard block (0 us overhead in Chrome/Firefox); emitted before supportsBlocks
  // so the WebKit 27.2 typed hue check can override the Q3 hop.
  if (webkitDecls.length) {
    chunks.push(`${NOT_ALPHA_SUPPORTS} {\n  ${formatRule(selector, webkitDecls)}\n}`);
  }

  // @supports blocks from select nodes and the WebKit 27.2 hue check.
  for (const [at, decls] of supportsBlocks) {
    chunks.push(`${at} {\n  ${formatRule(selector, decls)}\n}`);
  }

  // Unconditional `@container style(...)` blocks (when `styleSelectMode: 'container-only'`)
  for (const b of topContainerBlocks) chunks.push(b);

  // Chrome if() vs WebKit/Firefox @container readback
  if (ifDecls.length) {
    chunks.push(`${IF_SUPPORTS} {\n  ${formatRule(selector, ifDecls)}\n}`);
    chunks.push(`${NOT_IF_SUPPORTS} {\n  ${containerBlocks.join('\n  ')}\n}`);
  }

  return {
    css: chunks.filter(Boolean).join('\n'),
    registers: allRegs,
    varName,
    stats: sched.stats,
  };
}
