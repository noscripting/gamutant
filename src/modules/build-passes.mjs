// Pure PostCSS AST optimization, compaction, @supports coalescing, and @layer wrapping passes for build.mjs.
import { brotliCompressSync, constants as zc } from 'node:zlib';
import { extractParamNames, materializeTypedFnLocals, optimizeFnSheet, orderFnForBrotli, runAstHopOpt, stripNestedCalc } from './functions.mjs';
import { hoistPostInlineColorCse } from './css-linker.mjs';

export const topRules = (body) => {
  const rules = [];
  let depth = 0, start = 0;
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (c === '{') depth++;
    else if (c === '}') {
      depth--;
      if (!depth) { rules.push(body.slice(start, i + 1)); start = i + 1; }
    } else if (c === ';' && !depth) {
      rules.push(body.slice(start, i + 1));
      start = i + 1;
    }
  }
  return { rules, tail: body.slice(start) };
};

// Move .gamut-fit-gradient / .gamut-gradient-ease exclusive tail rules (strictly after the last shared .gamut-fit-screen
// rule, never touching earlier reset rules) immediately after that anchor so both MINDE mappers share gzip's 32 KB window.
export function colocateFitGradient(root) {
  let anchor = null;
  root.each((n) => {
    if (n.type === 'atrule' && (n.name === 'property' || n.name === 'function' || n.name === 'layer' || n.name === 'keyframes')) return;
    if (/\.gamut-fit-screen(?![\w-])/.test(n.toString())) anchor = n;
  });
  if (!anchor) return;
  let past = false;
  const tail = [];
  root.each((n) => {
    if (n === anchor) { past = true; return; }
    if (!past) return;
    if (n.type === 'atrule' && (n.name === 'property' || n.name === 'function' || n.name === 'layer' || n.name === 'keyframes')) return;
    const s = n.toString();
    const cls = [...new Set([...s.matchAll(/\.gamut-([a-z0-9-]+)/g)].map((m) => m[1]))];
    if (cls.length && cls.every((c) => c === 'fit-gradient' || c === 'gradient-ease')) tail.push(n);
  });
  for (const n of tail) { n.remove(); anchor.after(n); anchor = n; }
}

function atChainOf(rule) {
  const out = [];
  for (let p = rule.parent; p && p.type !== 'root'; p = p.parent) {
    if (p.type === 'atrule') out.push(`${p.name}:${p.params.replace(/\s+/g, ' ').trim()}`);
  }
  return out;
}

function selDominates(defSel, rdSel) {
  if (defSel === rdSel) return true;
  const defs = defSel.split(',').map((s) => s.trim());
  const rds = rdSel.split(',').map((s) => s.trim());
  const defClasses = new Set();
  for (const s of defs) {
    const m = s.match(/^\.(gamut-[a-z0-9-]+)$/);
    if (m) defClasses.add(m[1]);
  }
  if (!defClasses.size) return false;
  return rds.every((rs) => {
    if (/[\s>+~]/.test(rs)) return false;
    const m = rs.match(/^\.(gamut-[a-z0-9-]+)(?:$|\.|::|:)/);
    return m && defClasses.has(m[1]);
  });
}

// Shared core for inlining single-def unregistered private properties into dominated readers
// (always when fan-out === 1; also when fan-out >= 2 if net byte growth <= maxNet and rhs length <= maxLen).
// Used symmetrically on class rules (allowing cross-rule dominated reads) and @function bodies (same-block only).
function inlineSingleUseScope(scope, baseUnsafe, { skipInFnOrKf = false, allowCalls = true, allowCrossRule = false, maxNet = -Infinity, maxLen = 140, maxLen2 = 0, maxLen3 = 0 } = {}) {
  for (let changed = true; changed;) {
    changed = false;
    const decls = new Map(), reads = new Map(), readCount = new Map(), unsafe = new Set(baseUnsafe);
    scope.walkDecls((d) => {
      if (skipInFnOrKf) {
        for (let p = d.parent; p && p.type !== 'root'; p = p.parent) {
          if (p.type === 'atrule' && (p.name === 'keyframes' || p.name === 'function')) return;
        }
      }
      if (d.prop.startsWith('--gamut--')) {
        if (!decls.has(d.prop)) decls.set(d.prop, []);
        decls.get(d.prop).push(d);
      }
      for (const m of d.value.matchAll(/style\(\s*(--gamut--[\w-]+)/g)) unsafe.add(m[1]);
      for (const m of d.value.matchAll(/var\(\s*(--gamut--[\w-]+)\s*(,?)/g)) {
        if (m[2] === ',') unsafe.add(m[1]);
        if (!reads.has(m[1])) reads.set(m[1], []);
        reads.get(m[1]).push(d);
        readCount.set(m[1], (readCount.get(m[1]) ?? 0) + 1);
      }
      const stripped = d.value.replace(/var\(\s*--gamut--[\w-]+\s*(?:,|\))/g, '');
      for (const m of stripped.matchAll(/--gamut--[\w-]+/g)) unsafe.add(m[0]);
    });
    const callsOf = (val) => new Set([...val.matchAll(/(?<![\w-])(--[\w-]+)\(/g)].map((m) => m[1]));
    for (const [k, ds] of decls) {
      if (unsafe.has(k) || ds.length !== 1) continue;
      const rs = reads.get(k);
      const u = readCount.get(k) ?? 0;
      if (!rs || !u) continue;
      const def = ds[0];
      if (!def.parent || def.important) continue;
      let isCross = false;
      let domOk = true;
      const defChain = allowCrossRule ? atChainOf(def.parent) : null;
      const defIsCond = allowCrossRule && defChain.some((c) => c.startsWith('container:') || c.startsWith('media:'));
      for (const rd of rs) {
        if (rd === def || !rd.parent) { domOk = false; break; }
        if (rd.parent === def.parent) continue;
        if (!allowCrossRule || defIsCond || def.parent.type !== 'rule' || rd.parent.type !== 'rule') { domOk = false; break; }
        isCross = true;
        const rdChain = new Set(atChainOf(rd.parent));
        if (!defChain.every((c) => rdChain.has(c)) || !selDominates(def.parent.selector, rd.parent.selector)) { domOk = false; break; }
      }
      if (!domOk) continue;
      const rhs = def.value.trim();
      if (!rhs || /^(?:initial|inherit|unset|revert|revert-layer)$/i.test(rhs) || rhs.includes(k)) continue;
      if (/\bsibling-(?:index|count)\(/.test(rhs) && rs.some((rd) => /\bcolor-mix\(/.test(rd.value))) continue;
      if (u > 1) {
        if (!allowCalls && /--[\w-]+\(/.test(rhs)) continue;
        // Never duplicate expensive transcendental math across fanout >= 2 (prevents cascading 2x->17x blowup).
        if (/\b(?:pow|exp|log|atan2)\(/.test(rhs) || (rhs.length > 80 && /\b(?:asin|acos|atan|sin|cos|tan|sqrt|hypot)\(/.test(rhs))) continue;
        const okByFanout = (u === 2 && maxLen2 > 0 && rhs.length <= maxLen2)
          || (u === 3 && maxLen3 > 0 && rhs.length <= maxLen3);
        if (!okByFanout) {
          if (maxNet === -Infinity || rhs.length > maxLen) continue;
          const net = (u - 1) * rhs.length - (u + 1) * k.length - 5 * u - 2;
          if (net > maxNet) continue;
        }
      } else if (!allowCalls && /--[\w-]+\(/.test(rhs)) {
        const rd = rs[0];
        const rhsCalls = callsOf(rhs);
        let conflict = false;
        for (const c of callsOf(rd.value)) if (rhsCalls.has(c)) conflict = true;
        if (!conflict) scope.walkDecls((other) => {
          if (other === def || other === rd) return;
          for (const c of callsOf(other.value)) if (rhsCalls.has(c)) conflict = true;
        });
        if (conflict) continue;
      }
      const re = new RegExp(`var\\(\\s*${k.replace(/-/g, '\\-')}\\s*\\)`, 'g');
      const uniqReaders = new Set(rs);
      if (u > 1 && [...uniqReaders].some((rd) => rd.value.length + rhs.length * (rd.value.match(re)?.length ?? 1) > 16000)) continue;
      let replaced = false;
      for (const rd of uniqReaders) {
        if (re.test(rd.value)) {
          rd.value = rd.value.replace(re, () => rhs);
          replaced = true;
        }
      }
      if (!replaced) continue;
      const parent = def.parent;
      def.remove();
      for (let p = parent; p && p.type !== 'root' && Array.isArray(p.nodes) && p.nodes.length === 0;) {
        const up = p.parent;
        p.remove();
        p = up;
      }
      changed = true;
      if (u > 1 || isCross) break;
    }
  }
}

export function inlineSingleUse(root, { maxNet = -Infinity, maxLen = 140, maxLen2 = 0, maxLen3 = 0, allowCrossRule = false } = {}) {
  const unsafe = new Set();
  for (const c of ['x', 'y', 'z']) for (const p of ['qh', 'ql', 'E', 'sg']) unsafe.add(`--gamut--cx-${p}${c}`);
  root.walkAtRules((a) => {
    if (a.name === 'property') unsafe.add(a.params.trim());
    else if (a.name === 'container' || a.name === 'media' || a.name === 'supports') {
      for (const m of a.params.matchAll(/--gamut--[\w-]+/g)) unsafe.add(m[0]);
    } else if (a.name === 'keyframes' || a.name === 'function') {
      for (const m of a.toString().matchAll(/--gamut--[\w-]+/g)) unsafe.add(m[0]);
    }
  });
  inlineSingleUseScope(root, unsafe, { skipInFnOrKf: true, allowCalls: true, allowCrossRule, maxNet, maxLen, maxLen2, maxLen3 });
}

export function inlineSingleUseFn(root, { maxNet = -Infinity, maxLen = 140, maxLen2 = 0, maxLen3 = 0 } = {}) {
  const freeAcross = new Set();
  root.walkAtRules('function', (a) => {
    const bound = extractParamNames(a.params);
    a.walkDecls((d) => { if (d.prop.startsWith('--')) bound.add(d.prop); });
    const scan = (txt) => {
      for (const m of txt.matchAll(/(?:var|style)\(\s*(--gamut--[\w-]+)/g)) {
        if (!bound.has(m[1])) freeAcross.add(m[1]);
      }
    };
    scan(a.params);
    a.walkDecls((d) => scan(d.value));
  });
  root.walkAtRules('function', (a) => {
    const unsafe = new Set(freeAcross);
    for (const p of extractParamNames(a.params)) unsafe.add(p);
    for (const m of a.params.matchAll(/(?:var|style)\(\s*(--gamut--[\w-]+)/g)) unsafe.add(m[1]);
    a.walkAtRules((sub) => {
      for (const m of sub.params.matchAll(/--gamut--[\w-]+/g)) unsafe.add(m[0]);
    });
    inlineSingleUseScope(a, unsafe, { skipInFnOrKf: false, allowCalls: false, maxNet, maxLen, maxLen2, maxLen3 });
  });
}

// Move every top-level rule whose declarations define only single-declaration shared --gamut--* expressions
// right before its first reader so gzip's 32 KB window catches it (zero cascade effect).
export function colocateShared(root) {
  const declCount = new Map();
  root.walkDecls((d) => { if (d.prop.startsWith('--gamut--')) declCount.set(d.prop, (declCount.get(d.prop) ?? 0) + 1); });
  const movable = [];
  root.each((n) => {
    if (n.type === 'atrule' && (n.name === 'property' || n.name === 'function' || n.name === 'layer' || n.name === 'keyframes')) return;
    const props = [];
    n.walkDecls((d) => props.push(d.prop));
    if (props.length && props.every((p) => p.startsWith('--gamut--') && declCount.get(p) === 1)) movable.push([n, props]);
  });
  for (const [n, props] of movable) {
    const re = new RegExp(`var\\((?:${props.map((p) => p.replace(/-/g, '\\-')).join('|')})[,)]`);
    let first = null;
    root.each((m) => {
      if (first || m === n) return;
      if (m.type === 'atrule' && (m.name === 'property' || m.name === 'layer' || m.name === 'keyframes')) return;
      if (re.test(m.toString())) first = m;
    });
    if (first && root.index(first) < root.index(n)) { n.remove(); first.before(n); }
  }
}

// Merge identical nested bit-readback `@container style(--gamut--rb-o:...)` rules across same-bank parts
// into one shared rule with a combined selector list (parts.mjs trims selector lists back per part).
export function mergeReadbackContainers(root) {
  const byKey = new Map();
  root.walkAtRules('container', (at) => {
    if (!at.params.includes('--gamut--rb-o')) return;
    if (at.parent?.type !== 'rule' || at.nodes?.length !== 1 || at.nodes[0].type !== 'decl') return;
    const rule = at.parent, decl = at.nodes[0], grand = rule.parent;
    const grandKey = grand?.type === 'atrule' ? `${grand.name}:${grand.params}` : 'root';
    const key = `${grandKey}\n${at.params}\n${decl.prop}:${decl.value}`;
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push({ at, rule, grand });
  });
  const sharedRules = new Map();
  for (const entries of byKey.values()) {
    if (entries.length < 2) continue;
    const sels = [...new Set(entries.flatMap((e) => e.rule.selectors))].join(',');
    const grand = entries[0].grand;
    const rKey = `${grand?.type === 'atrule' ? `${grand.name}:${grand.params}` : 'root'}\n${sels}`;
    let shared = sharedRules.get(rKey);
    if (!shared) {
      shared = entries[0].rule.clone({ selector: sels, nodes: [] });
      entries[0].rule.before(shared);
      sharedRules.set(rKey, shared);
    }
    const kept = entries[0].at;
    kept.remove();
    shared.append(kept);
    for (let i = 1; i < entries.length; i++) entries[i].at.remove();
  }
}

// Unwrap redundant nested identical @supports blocks, merge adjacent sibling @supports blocks
// with identical conditions, and coalesce non-adjacent identical @supports blocks whenever every
// intervening node writes a completely disjoint set of custom properties (100% cascade-preserving
// even under arbitrary multi-class element composition).
export function coalesceSupports(root, { exclusiveGroups = null } = {}) {
  const norm = (s) => s.replace(/\s+/g, ' ').trim();
  const isNegPair = (a, b) => {
    if (a.type !== 'atrule' || b.type !== 'atrule' || a.name !== 'supports' || b.name !== 'supports') return false;
    const ka = norm(a.params), kb = norm(b.params);
    return kb === `not ${ka}` || ka === `not ${kb}` || kb === `not (${ka})` || ka === `not (${kb})`;
  };
  const nodeUnits = (node) => {
    if (!exclusiveGroups) return null;
    const out = new Set();
    let ok = true;
    const scanRule = (r) => {
      for (const sel of r.selectors) {
        if (/[ >+~]/.test(sel.trim())) { ok = false; return; }
        const hits = [...sel.matchAll(/\.(gamut-[a-z0-9-]+)(?![\w-])/g)].map((m) => m[1]).filter((c) => exclusiveGroups.has(c));
        if (!hits.length) { ok = false; return; }
        for (const h of hits) {
          const [bank, unit] = exclusiveGroups.get(h);
          if (bank !== 'o' && bank !== 't') { ok = false; return; }
          out.add(`${bank}\0${unit}`);
        }
      }
    };
    if (node.type === 'rule') scanRule(node);
    else node.walkRules?.(scanRule);
    return ok && out.size ? out : null;
  };
  const propsOf = (node) => {
    const s = new Set();
    let hasNonCustom = false;
    const walk = (n) => {
      if (n.type === 'decl') {
        if (n.prop.startsWith('--')) s.add(n.prop);
        else hasNonCustom = true;
      } else if (n.nodes) n.nodes.forEach(walk);
    };
    walk(node);
    return { s, hasNonCustom, units: nodeUnits(node) };
  };
  const sameBankDisjointUnits = (ua, ub) => {
    if (!ua || !ub) return false;
    const banksA = new Set([...ua].map((x) => x.split('\0')[0]));
    const banksB = new Set([...ub].map((x) => x.split('\0')[0]));
    if (banksA.size !== 1 || banksB.size !== 1 || [...banksA][0] !== [...banksB][0]) return false;
    for (const u of ua) if (ub.has(u)) return false;
    return true;
  };
  const commutes = (aNode, a, bNode, b) => {
    if (isNegPair(aNode, bNode)) return true;
    if (sameBankDisjointUnits(a.units, b.units)) return true;
    if (a.hasNonCustom && b.hasNonCustom) return false;
    for (const p of a.s) if (b.s.has(p)) return false;
    return true;
  };
  const visit = (container, enclosingSupports) => {
    if (!container.nodes?.length) return;
    // 1. Unwrap nested @supports identical to an enclosing @supports condition.
    for (const child of container.nodes.slice()) {
      if (child.type === 'atrule' && child.name === 'supports') {
        const key = norm(child.params);
        if (enclosingSupports.has(key)) {
          const kids = child.nodes ? child.nodes.slice() : [];
          for (const k of kids) { k.remove(); child.before(k); }
          child.remove();
          continue;
        }
        const nextSet = new Set(enclosingSupports);
        nextSet.add(key);
        visit(child, nextSet);
      } else if (child.nodes?.length) {
        visit(child, enclosingSupports);
      }
    }
    // 2. Merge immediately adjacent sibling @supports blocks with identical normalized params.
    let i = 0;
    while (i + 1 < container.nodes.length) {
      const a = container.nodes[i], b = container.nodes[i + 1];
      if (a.type === 'atrule' && b.type === 'atrule' && a.name === 'supports' && b.name === 'supports' && norm(a.params) === norm(b.params)) {
        for (const k of (b.nodes ?? []).slice()) { k.remove(); a.append(k); }
        b.remove();
        continue;
      }
      i++;
    }
    // 3. Coalesce non-adjacent identical @supports blocks when property writes strictly commute.
    for (let idx = 0; idx < container.nodes.length; idx++) {
      const a = container.nodes[idx];
      if (a.type !== 'atrule' || a.name !== 'supports') continue;
      const aKey = norm(a.params);
      for (let j = idx + 1; j < container.nodes.length;) {
        const b = container.nodes[j];
        if (b.type === 'atrule' && b.name === 'supports' && norm(b.params) === aKey) {
          const bp = propsOf(b), ap = propsOf(a);
          let okBack = !bp.hasNonCustom;
          for (let k = idx + 1; k < j && okBack; k++) if (!commutes(b, bp, container.nodes[k], propsOf(container.nodes[k]))) okBack = false;
          if (okBack) {
            for (const kid of (b.nodes ?? []).slice()) { kid.remove(); a.append(kid); }
            b.remove();
            continue;
          }
          let okFwd = !ap.hasNonCustom;
          for (let k = idx + 1; k < j && okFwd; k++) if (!commutes(a, ap, container.nodes[k], propsOf(container.nodes[k]))) okFwd = false;
          if (okFwd) {
            const firstB = b.nodes?.[0];
            for (const kid of (a.nodes ?? []).slice()) { kid.remove(); if (firstB) firstB.before(kid); else b.append(kid); }
            a.remove();
            idx--;
            break;
          }
        }
        j++;
      }
    }
  };
  visit(root, new Set());
}

// Merge sibling rules with identical selector inside the same parent block when intervening nodes
// write disjoint properties (100% cascade-preserving; exposes additional same-block inlining).
export function mergeSameSelectorRules(root) {
  const normSel = (s) => s.replace(/\s*,\s*/g, ',').replace(/\s+/g, ' ').trim();
  const propsOf = (node) => {
    const s = new Set();
    let hasNonCustom = false;
    const walk = (n) => {
      if (n.type === 'decl') {
        if (n.prop.startsWith('--')) s.add(n.prop);
        else hasNonCustom = true;
      } else if (n.nodes) n.nodes.forEach(walk);
    };
    walk(node);
    return { s, hasNonCustom };
  };
  const visit = (container) => {
    if (!container.nodes?.length) return;
    for (const child of container.nodes) {
      if (child.type === 'atrule' && child.name !== 'keyframes' && child.name !== 'property' && child.name !== 'function') {
        visit(child);
      }
    }
    for (let i = 0; i < container.nodes.length; i++) {
      const a = container.nodes[i];
      if (a.type !== 'rule') continue;
      const aSel = normSel(a.selector);
      for (let j = i + 1; j < container.nodes.length;) {
        const b = container.nodes[j];
        if (b.type === 'rule' && normSel(b.selector) === aSel) {
          const bp = propsOf(b);
          let ok = !bp.hasNonCustom;
          for (let k = i + 1; k < j && ok; k++) {
            const kp = propsOf(container.nodes[k]);
            if (kp.hasNonCustom && bp.hasNonCustom) { ok = false; break; }
            for (const p of bp.s) if (kp.s.has(p)) { ok = false; break; }
          }
          if (ok) {
            const bDecls = new Set();
            for (const kid of (b.nodes ?? []).slice()) {
              if (kid.type === 'decl') bDecls.add(kid.prop);
            }
            for (const kid of (a.nodes ?? []).slice()) {
              if (kid.type === 'decl' && bDecls.has(kid.prop) && !kid.important) kid.remove();
            }
            for (const kid of (b.nodes ?? []).slice()) { kid.remove(); a.append(kid); }
            b.remove();
            continue;
          }
        }
        j++;
      }
    }
  };
  visit(root);
}

// Remove unregistered private --gamut--* declarations that have zero var()/style() readers anywhere in the sheet
// (never touching @keyframes, @function, or @property-registered names).
export function pruneDeadPrivates(root) {
  const registered = new Set();
  root.walkAtRules('property', (a) => registered.add(a.params.trim()));
  for (let changed = true; changed;) {
    changed = false;
    const reads = new Set();
    root.walkAtRules((a) => {
      for (const m of a.params.matchAll(/(?:var|style)\(\s*(--gamut--[\w-]+)/g)) reads.add(m[1]);
    });
    root.walkDecls((d) => {
      for (const m of d.value.matchAll(/(?:var|style)\(\s*(--gamut--[\w-]+)/g)) reads.add(m[1]);
    });
    root.walkDecls((d) => {
      if (!d.prop.startsWith('--gamut--') || registered.has(d.prop) || reads.has(d.prop)) return;
      for (let p = d.parent; p && p.type !== 'root'; p = p.parent) {
        if (p.type === 'atrule' && (p.name === 'keyframes' || p.name === 'function')) return;
      }
      const parent = d.parent;
      d.remove();
      changed = true;
      for (let p = parent; p && p.type !== 'root' && Array.isArray(p.nodes) && p.nodes.length === 0;) {
        const up = p.parent;
        p.remove();
        p = up;
      }
    });
  }
  // Drop any private `@property --gamut--*` that is never referenced anywhere in the sheet.
  const used = new Set();
  root.walkRules((r) => {
    for (let p = r.parent; p && p.type !== 'root'; p = p.parent) {
      if (p.type === 'atrule' && p.name === 'function') return;
    }
    for (const m of r.toString().matchAll(/--[\w-]+/g)) used.add(m[0]);
  });
  root.walkAtRules((a) => {
    if (a.name === 'property' || a.name === 'function') return;
    for (const m of a.params.matchAll(/--[\w-]+/g)) used.add(m[0]);
  });
  root.walkAtRules('property', (a) => {
    const nm = a.params.trim();
    if (nm.startsWith('--gamut--') && !used.has(nm)) a.remove();
  });
}

// Drop private @function --gamut--* rules that are unreachable from any public @function --gamut-*.
export function pruneDeadFunctions(root) {
  const byName = new Map();
  const publicRoots = [];
  root.walkAtRules('function', (a) => {
    const nm = a.params.match(/^(--[\w-]+)/)?.[1];
    if (!nm) return;
    byName.set(nm, a);
    if (nm.startsWith('--gamut-') && !nm.startsWith('--gamut--')) publicRoots.push(nm);
  });
  if (!publicRoots.length) return;
  const live = new Set(publicRoots);
  const q = [...publicRoots];
  while (q.length) {
    const cur = q.pop(), node = byName.get(cur);
    if (!node) continue;
    const scan = (txt) => {
      for (const m of txt.matchAll(/(?<![\w-])(--gamut--[\w-]+)\s*\(/g)) {
        if (byName.has(m[1]) && !live.has(m[1])) { live.add(m[1]); q.push(m[1]); }
      }
    };
    scan(node.params.slice(cur.length));
    node.walkDecls((d) => scan(d.value));
  }
  for (const [nm, node] of byName) {
    if (nm.startsWith('--gamut--') && !live.has(nm)) node.remove();
  }
}

export function hoistProperties(root) {
  const props = [];
  root.each((n) => { if (n.type === 'atrule' && n.name === 'property') { props.push(n); n.remove(); } });
  props.sort((a, b) => a.nodes.map((x) => x.toString()).join().localeCompare(b.nodes.map((x) => x.toString()).join()) || a.params.localeCompare(b.params));
  const layer = root.nodes.find((n) => n.type === 'atrule' && n.name === 'layer');
  if (layer) { for (const p of props.reverse()) layer.after(p); }
  else { for (const p of props.reverse()) root.prepend(p); }
}

// Shorter spellings of the same number, exact by CSS Values 4's own definitions:
//   clamp(0,sign(X),1)      -> max(0,sign(X))
//   clamp(0,1 - sign(X),1)  -> min(1,1 - sign(X))
//   round(nearest,X[,1])    -> round(X)
//   round(kw,X,1)           -> round(kw,X)
//   round(X,1)              -> round(X)
//   calc(f(...))            -> f(...)
const MATH_HEAD = /^(?:min|max|clamp|hypot|sqrt|pow|log|exp|sin|cos|tan|atan2|atan|abs|sign|round|mod|rem|progress)\($/;
const ROUND_KW = new Set(['nearest', 'up', 'down', 'to-zero']);
const closing = (s, k) => { let d = 1; for (; d && k < s.length; k++) { if (s[k] === '(') d++; else if (s[k] === ')') d--; } return d ? -1 : k; };
const splitTopCommas = (s) => {
  const out = [];
  let d = 0, st = 0;
  for (let k = 0; k < s.length; k++) {
    if (s[k] === '(') d++;
    else if (s[k] === ')') d--;
    else if (d === 0 && s[k] === ',') { out.push(s.slice(st, k).trim()); st = k + 1; }
  }
  out.push(s.slice(st).trim());
  return out;
};
function foldRound(s) {
  let out = '', i = 0;
  while (i < s.length) {
    const j = s.indexOf('round(', i);
    if (j < 0) { out += s.slice(i); break; }
    if (j > 0 && /[\w-]/.test(s[j - 1])) { out += s.slice(i, j + 6); i = j + 6; continue; }
    const e = closing(s, j + 6);
    if (e < 0) { out += s.slice(i); break; }
    const inner = foldRound(s.slice(j + 6, e - 1));
    const args = splitTopCommas(inner);
    let rep = null;
    if (args.length === 3 && ROUND_KW.has(args[0]) && args[2] === '1') {
      rep = args[0] === 'nearest' ? `round(${args[1]})` : `round(${args[0]},${args[1]})`;
    } else if (args.length === 2 && args[0] === 'nearest') {
      rep = `round(${args[1]})`;
    } else if (args.length === 2 && !ROUND_KW.has(args[0]) && args[1] === '1') {
      rep = `round(${args[0]})`;
    }
    out += rep ? s.slice(i, j) + rep : `${s.slice(i, j + 6)}${inner})`;
    i = e;
  }
  return out;
}
const MATH_CTX = /^(?:calc|min|max|clamp|hypot|sqrt|pow|log|exp|sin|cos|tan|atan2|atan|abs|sign|round|mod|rem|progress)$/i;
function unwrapNestedCalc(s) {
  let out = '', i = 0;
  const stack = []; // true when direct math-expression context
  while (i < s.length) {
    if (s[i] === '(') {
      let j = i - 1;
      while (j >= 0 && /[a-zA-Z0-9_-]/.test(s[j])) j--;
      const fn = s.slice(j + 1, i);
      const inMath = stack.length > 0 && stack[stack.length - 1];
      if (inMath && fn === 'calc' && (j < 0 || !/[a-zA-Z0-9_-]/.test(s[j]))) {
        const e = closing(s, i + 1);
        if (e > 0) {
          // Strip the 'calc' already copied to `out`
          out = out.slice(0, out.length - 4);
          const inner = unwrapNestedCalc(s.slice(i + 1, e - 1));
          const prev = out.trimEnd().slice(-1);
          const next = s.slice(e).trimStart()[0] ?? '';
          const bareArg = (prev === '(' || prev === ',') && (next === ')' || next === ',');
          out += bareArg ? inner : `(${inner})`;
          i = e;
          continue;
        }
      }
      stack.push(fn ? MATH_CTX.test(fn) : inMath);
      out += '(';
      i++;
    } else if (s[i] === ')') {
      if (stack.length) stack.pop();
      out += ')';
      i++;
    } else {
      out += s[i++];
    }
  }
  return out;
}
function splitTopMul(inner) {
  let s = inner.trim(), neg = false;
  while (s.startsWith('(') && closing(s, 1) === s.length) s = s.slice(1, -1).trim();
  if (s.startsWith('-')) { neg = true; s = s.slice(1).trim(); }
  else if (s.startsWith('+')) { s = s.slice(1).trim(); }
  const factors = [];
  let depth = 0, start = 0, op = '*';
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '(') depth++;
    else if (c === ')') depth--;
    else if (depth === 0) {
      if ((c === '+' || c === '-') && !(i > 0 && /[eE]/.test(s[i - 1]) && /[\d.]/.test(s[i - 2] ?? ''))) {
        return null; // top-level additive term: exp(a + b*log(x)) != pow(x, b)
      }
      if (c === '*' || c === '/') {
        const tok = s.slice(start, i).trim();
        if (!tok) return null;
        factors.push({ op, text: tok });
        op = c;
        start = i + 1;
      }
    }
  }
  const last = s.slice(start).trim();
  if (!last) return null;
  factors.push({ op, text: last });
  return { neg, factors };
}
function foldExpLog(s) {
  let out = '', i = 0;
  while (i < s.length) {
    const j = s.indexOf('exp(', i);
    if (j < 0) { out += s.slice(i); break; }
    if (j > 0 && /[\w-]/.test(s[j - 1])) { out += s.slice(i, j + 4); i = j + 4; continue; }
    const e = closing(s, j + 4);
    if (e < 0) { out += s.slice(i); break; }
    const inner = foldExpLog(s.slice(j + 4, e - 1));
    let rep = null;
    const parsed = inner.includes('log(') ? splitTopMul(inner) : null;
    if (parsed) {
      const idx = parsed.factors.findIndex((f) => {
        if (f.op !== '*' || !f.text.startsWith('log(') || closing(f.text, 4) !== f.text.length) return false;
        return splitTopCommas(f.text.slice(4, -1)).length === 1;
      });
      if (idx >= 0) {
        const base = parsed.factors[idx].text.slice(4, -1).trim();
        const rem = parsed.factors.filter((_, k) => k !== idx);
        let expStr;
        if (!rem.length) {
          expStr = parsed.neg ? '-1' : '1';
        } else if (rem[0].op === '/') {
          expStr = (parsed.neg ? '-1' : '1') + rem.map((f) => `${f.op}${f.text}`).join('');
        } else {
          let first = rem[0].text;
          let neg = parsed.neg;
          if (neg && first.startsWith('-')) { neg = false; first = first.slice(1).trim(); }
          if (!neg && rem.length === 1 && first.startsWith('(') && closing(first, 1) === first.length) {
            first = first.slice(1, -1).trim();
          }
          expStr = (neg ? '-' : '') + first + rem.slice(1).map((f) => `${f.op}${f.text}`).join('');
        }
        rep = `pow(${base},${expStr})`;
      }
    }
    out += rep ? s.slice(i, j) + rep : `${s.slice(i, j + 4)}${inner})`;
    i = e;
  }
  return out;
}
export function peephole(s) {
  let t = '', i = 0;
  for (;;) {
    const j = s.indexOf('clamp(0,', i);
    if (j < 0) { t += s.slice(i); break; }
    t += s.slice(i, j);
    const e = closing(s, j + 6);
    const inner = e < 0 ? '' : s.slice(j + 8, e - 1), v = inner.slice(0, -2);
    const whole = (x) => x.startsWith('sign(') && closing(x, 5) === x.length;
    if (inner.endsWith(',1') && whole(v)) { t += `max(0,${v})`; i = e; }
    else if (inner.endsWith(',1') && v.startsWith('1 - ') && whole(v.slice(4))) { t += `min(1,${v})`; i = e; }
    else if (inner.endsWith(',1') && v.endsWith(' + 1') && whole(v.slice(0, -4))) { t += `min(1,${v})`; i = e; }
    else if (inner.endsWith(',1') && v.startsWith('1 + ') && whole(v.slice(4))) { t += `min(1,${v})`; i = e; }
    else { t += 'clamp(0,'; i = j + 8; }
  }
  s = unwrapNestedCalc(foldExpLog(foldRound(t))); t = ''; i = 0;
  for (;;) {
    const j = s.indexOf('calc(', i);
    if (j < 0) { t += s.slice(i); break; }
    t += s.slice(i, j);
    const e = closing(s, j + 5), inner = e < 0 ? '' : s.slice(j + 5, e - 1), m = inner.match(/^[a-z0-9]+\(/);
    if ((j === 0 || !/[\w-]/.test(s[j - 1])) && ((m && MATH_HEAD.test(m[0]) && closing(inner, m[0].length) === inner.length) || /^-?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?$/.test(inner))) {
      t += inner; i = e;
    } else {
      t += 'calc('; i = j + 5;
    }
  }
  for (let prev = ''; prev !== t;) { prev = t; t = t.replace(/\(\(([^()]+)\)\)/g, '($1)'); }
  return t;
}

const MATH_SCOPE_FNS = new Set([
  'calc', 'min', 'max', 'clamp', 'sign', 'abs', 'round', 'mod', 'rem',
  'hypot', 'sqrt', 'pow', 'log', 'exp', 'sin', 'cos', 'tan', 'asin', 'acos', 'atan', 'atan2', 'progress',
]);

// Only replace `/k` with `*recip` when `recip.length <= k.length + 1` (0 to +1 char):
// longer reciprocals like `/64 -> *.015625` (+5 chars) and `/256 -> *.00390625` (+6 chars)
// add more Blink/WebKit tokenization & float-parse work than the `Invert` node saves
// (measured on fit-screen: +10,404 Chrome, +7,310 WebKit).
const EXACT_RECIP_5 = new Map([
  ['2', '.5'], ['5', '.2'], ['10', '.1'],
  ['20', '.05'], ['25', '.04'], ['50', '.02'],
  ['100', '.01'], ['125', '.008'], ['200', '.005'],
  ['250', '.004'], ['500', '.002'], ['1000', '.001'],
]);

// Flatten redundant associative parens and replace exact short `/k` divisions with `*recip`

// avoids Blink/WebKit/Firefox `Invert` AST nodes, hardware `fdiv`, and extra Sum/Product Vector copies.
function flattenMathParens(src, prec = 5) {
  let s = src;
  for (let iter = 0; iter < 4; iter++) {
    const inMath = [];
    let changed = false, out = '', i = 0;
    while (i < s.length) {
      const ch = s[i];
      if (ch === '(') {
        let j = i - 1;
        while (j >= 0 && /[a-z0-9_-]/i.test(s[j])) j--;
        const fn = s.slice(j + 1, i).toLowerCase();
        const curMath = inMath.length ? inMath[inMath.length - 1] : false;
        if (!fn && curMath) {
          const e = closing(s, i + 1);
          if (e > i + 1) {
            const inner = s.slice(i + 1, e - 1);
            const prev3 = out.slice(-3), prev1 = out.slice(-1);
            const next3 = s.slice(e, e + 3), next1 = s[e] ?? '';
            const safeLeft = prev1 === '(' || prev1 === ',' || prev3 === ' + ';
            const safeRight = next1 === ')' || next1 === ',' || next3 === ' + ' || next3 === ' - ';
            let hasTopAddSub = false, hasTopComma = false, d = 0;
            for (let k = 0; k < inner.length; k++) {
              const c = inner[k];
              if (c === '(') d++;
              else if (c === ')') d--;
              else if (d === 0) {
                if (c === ',') hasTopComma = true;
                else if (c === ' ' && (inner[k + 1] === '+' || inner[k + 1] === '-') && inner[k + 2] === ' ') hasTopAddSub = true;
              }
            }
            const safeMul = !hasTopAddSub && !hasTopComma && (safeLeft || prev1 === '*') && (safeRight || next1 === '*' || next1 === '/');
            if (!hasTopComma && ((safeLeft && safeRight) || safeMul)) {
              out += inner;
              i = e;
              changed = true;
              continue;
            }
          }
        }
        inMath.push(fn ? MATH_SCOPE_FNS.has(fn) : curMath);
        out += ch; i++; continue;
      }
      if (ch === ')') {
        if (inMath.length) inMath.pop();
        out += ch; i++; continue;
      }
      if (ch === '/' && inMath.length && inMath[inMath.length - 1] && /[a-z)]$/i.test(out)) {
        const dm = s.slice(i + 1).match(/^(\d+)(?![\d.%a-zA-Z_-])/);
        if (dm) {
          const recip = EXACT_RECIP_5.get(dm[1]);
          if (recip) {
            out += '*' + recip;
            i += 1 + dm[1].length;
            changed = true;
            continue;
          }
        }
      }
      out += ch; i++;
    }
    s = out;
    if (!changed) break;
  }
  return s;
}

const COLOR_ALPHA_FNS = new Set(['color', 'oklab', 'oklch', 'lab', 'lch', 'hsl', 'hwb', 'rgb']);

function splitTopLevel(s, sep) {
  const out = [];
  let d = 0, start = 0;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '(') d++;
    else if (s[i] === ')') d--;
    else if (s[i] === sep && d === 0) { out.push(s.slice(start, i).trim()); start = i + 1; }
  }
  out.push(s.slice(start).trim());
  return out;
}

function topLevelChar(inner, ch) {
  let d = 0;
  for (let i = 0; i < inner.length; i++) {
    if (inner[i] === '(') d++;
    else if (inner[i] === ')') d--;
    else if (inner[i] === ch && d === 0) return i;
  }
  return -1;
}

function stripParens(s) {
  let out = '', d = 0;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '(') d++;
    else if (s[i] === ')') d = Math.max(0, d - 1);
    else if (d === 0) out += s[i];
  }
  return out;
}

function extractRelOrigin(inner) {
  const rest = inner.slice(5).trim();
  if (!rest) return null;
  let d = 0, i = 0;
  for (; i < rest.length; i++) {
    const c = rest[i];
    if (c === '(') d++;
    else if (c === ')') d--;
    else if (d === 0 && /\s/.test(c)) break;
  }
  return rest.slice(0, i).trim();
}

function isOpaqueColorExpr(raw, opaqueProps) {
  let s = raw.trim();
  while (/^var\(--[\w-]+\)\s+/.test(s)) s = s.replace(/^var\(--[\w-]+\)\s+/, '');
  if (!s) return false;
  if (/^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(s)) return true;
  if (/^(?:black|white|red|green|blue|yellow|cyan|magenta|gray|grey|silver|maroon|navy|teal|olive|purple|lime|aqua|fuchsia|orange|rebeccapurple)$/i.test(s)) return true;
  const fm = /^([a-z-]+)\(/i.exec(s);
  if (!fm) return false;
  const open = fm[1].length;
  if (closing(s, open + 1) !== s.length) return false;
  const fn = fm[1].toLowerCase();
  const inner = s.slice(open + 1, -1).trim();
  if (fn === 'var') {
    const parts = splitTopLevel(inner, ',');
    if (!opaqueProps.has(parts[0])) return false;
    return parts.length === 1 || isOpaqueColorExpr(parts.slice(1).join(','), opaqueProps);
  }
  if (fn === 'if') {
    const branches = splitTopLevel(inner, ';').filter(Boolean);
    if (!branches.length) return false;
    return branches.every((br) => {
      const col = topLevelChar(br, ':');
      if (col < 0) return false;
      return isOpaqueColorExpr(br.slice(col + 1), opaqueProps);
    });
  }
  if (fn === 'color-mix') {
    const parts = splitTopLevel(inner, ',');
    const items = /^in\s+/i.test(parts[0]) ? parts.slice(1) : parts;
    if (items.length < 2) return false;
    // Only treat as opaque when no component carries a top-level percentage or calc weight.
    return items.every((it) => {
      const top = stripParens(it).trim();
      if (/%/.test(top) || /\s/.test(top)) return false;
      return isOpaqueColorExpr(it, opaqueProps);
    });
  }
  if (COLOR_ALPHA_FNS.has(fn)) {
    const sl = topLevelChar(inner, '/');
    if (sl >= 0) {
      const a = inner.slice(sl + 1).trim();
      if (a === '1' || a === '100%') return true;
      if (a !== 'alpha') return false;
    }
    if (/^from\s+/i.test(inner)) {
      const origin = extractRelOrigin(inner);
      return origin ? isOpaqueColorExpr(origin, opaqueProps) : false;
    }
    return true;
  }
  return false;
}

function hasExternalVar(str, definedProps) {
  let i = 0;
  while (i < str.length) {
    if (str.startsWith('var(', i) && (i === 0 || !/[a-z0-9_-]/i.test(str[i - 1]))) {
      const end = closing(str, i + 4);
      if (end > i + 4) {
        const inner = str.slice(i + 4, end - 1);
        const comma = topLevelChar(inner, ',');
        const name = (comma < 0 ? inner : inner.slice(0, comma)).trim();
        if (!definedProps.has(name)) return true;
        if (comma >= 0 && hasExternalVar(inner.slice(comma + 1), definedProps)) return true;
        i = end;
        continue;
      }
    }
    i++;
  }
  return false;
}

function solveOpaqueSet(declsByProp, unsafe, allowProp, definedProps) {
  const opaque = new Set();
  for (let changed = true; changed;) {
    changed = false;
    for (const [prop, vals] of declsByProp) {
      if (opaque.has(prop) || unsafe.has(prop) || (allowProp && !allowProp(prop))) continue;
      if (vals.length && vals.every((v) => !hasExternalVar(v, definedProps) && isOpaqueColorExpr(v, opaque))) {
        opaque.add(prop);
        changed = true;
      }
    }
  }
  return opaque;
}

function rewriteRedundantAlphaExpr(str, opaqueProps, definedProps) {
  let out = '', i = 0;
  while (i < str.length) {
    const m = str.slice(i).match(/^([a-z-]+)\(/i);
    if (m && (i === 0 || !/[a-z0-9_-]/i.test(str[i - 1]))) {
      const fn = m[1].toLowerCase();
      const open = i + fn.length;
      const end = closing(str, open + 1);
      if (end > open) {
        if (fn === 'style') {
          out += str.slice(i, end);
          i = end;
          continue;
        }
        if (COLOR_ALPHA_FNS.has(fn)) {
          const rawInner = str.slice(open + 1, end - 1);
          const inner = rewriteRedundantAlphaExpr(rawInner, opaqueProps, definedProps);
          const sl = topLevelChar(inner, '/');
          if (sl >= 0) {
            const head = inner.slice(0, sl).trimEnd();
            const alpha = inner.slice(sl + 1).trim();
            const isRel = /^from\s+/i.test(head);
            if (!isRel && (alpha === '1' || alpha === '100%')) {
              out += `${fn}(${head})`;
              i = end;
              continue;
            }
            if (isRel && alpha === 'alpha') {
              out += `${fn}(${head})`;
              i = end;
              continue;
            }
            if (isRel && (alpha === '1' || alpha === '100%')) {
              const origin = extractRelOrigin(head);
              if (origin && !hasExternalVar(origin, definedProps) && isOpaqueColorExpr(origin, opaqueProps)) {
                out += `${fn}(${head})`;
                i = end;
                continue;
              }
            }
          }
          out += `${fn}(${inner})`;
          i = end;
          continue;
        }
      }
    }
    out += str[i];
    i++;
  }
  return out;
}

// Strip provably-redundant `/1` and `/alpha` clauses from color expressions per class & per @function

// Never touches style() queries, @keyframes, or relative colors whose origin alpha is not provably opaque.
export function stripRedundantAlpha(root) {
  const nonInheriting = new Set();
  const registeredProps = new Set();
  const unsafe = new Set();
  root.walkAtRules((a) => {
    if (a.name === 'property') {
      const pName = a.params.trim();
      registeredProps.add(pName);
      let inh = 'true';
      a.walkDecls('inherits', (d) => { inh = d.value.trim(); });
      if (inh === 'false') nonInheriting.add(pName);
    } else if (a.name === 'keyframes') {
      for (const m of a.toString().matchAll(/--[\w-]+/g)) unsafe.add(m[0]);
    } else if (a.name === 'function') {
      const fnDecls = new Map();
      const fnUnsafe = new Set();
      const open = a.params.indexOf('('), close = a.params.lastIndexOf(')');
      if (open >= 0 && close > open) {
        for (const m of a.params.slice(open + 1, close).matchAll(/--[\w-]+/g)) fnUnsafe.add(m[0]);
      }
      a.walkDecls((d) => {
        if (d.prop.startsWith('--')) {
          if (!fnDecls.has(d.prop)) fnDecls.set(d.prop, []);
          fnDecls.get(d.prop).push(d.value.trim());
        }
      });
      const fnDefined = new Set(registeredProps);
      for (let changed = true; changed;) {
        changed = false;
        for (const [p, vals] of fnDecls) {
          if (fnDefined.has(p) || fnUnsafe.has(p)) continue;
          if (vals.length && vals.every((v) => v !== 'initial' && !/\binitial\b/.test(v) && !hasExternalVar(v, fnDefined))) {
            fnDefined.add(p);
            changed = true;
          }
        }
      }
      const fnOpaque = solveOpaqueSet(fnDecls, fnUnsafe, null, fnDefined);
      a.walkDecls((d) => {
        if (d.prop === 'src' || d.value.includes('data:') || (!d.value.includes('/1)') && !d.value.includes('/alpha)'))) return;
        d.value = rewriteRedundantAlphaExpr(d.value, fnOpaque, fnDefined);
      });
    }
  });

  const clsRe = /\.(gamut-[a-z0-9-]+)(?![\w-])/g;
  const allClasses = new Set();
  const ruleMeta = [];
  root.walkRules((r) => {
    let conditional = false;
    for (let p = r.parent; p && p.type !== 'root'; p = p.parent) {
      if (p.type === 'atrule' && (p.name === 'keyframes' || p.name === 'function')) return;
      if (p.type === 'atrule' && (p.name === 'container' || p.name === 'media' || p.name === 'supports')) conditional = true;
    }
    const classes = [...new Set([...r.selector.matchAll(clsRe)].map((m) => m[1]))];
    for (const c of classes) allClasses.add(c);
    const bareSels = new Set(r.selector.split(',').map((s) => s.trim()));
    ruleMeta.push({ rule: r, classes, conditional, bareSels });
  });

  const opaqueByClass = new Map();
  const definedByClass = new Map();
  for (const cls of allClasses) {
    const declsByProp = new Map();
    const baseSet = new Set();
    const maybeInitial = new Set();
    for (const { rule, classes, conditional, bareSels } of ruleMeta) {
      if (classes.length && !classes.includes(cls)) continue;
      const isBaseForCls = !conditional && bareSels.has(`.${cls}`);
      rule.walkDecls((d) => {
        if (!d.prop.startsWith('--gamut--')) return;
        const v = d.value.trim();
        if (isBaseForCls && v !== 'initial') baseSet.add(d.prop);
        if (v === 'initial' || /\binitial\b/.test(v)) maybeInitial.add(d.prop);
        if (!declsByProp.has(d.prop)) declsByProp.set(d.prop, []);
        declsByProp.get(d.prop).push(v);
      });
    }
    const definedProps = new Set(registeredProps);
    for (let changed = true; changed;) {
      changed = false;
      for (const p of baseSet) {
        if (definedProps.has(p) || maybeInitial.has(p) || unsafe.has(p)) continue;
        const vals = declsByProp.get(p) ?? [];
        if (vals.length && vals.every((v) => !hasExternalVar(v, definedProps))) {
          definedProps.add(p);
          changed = true;
        }
      }
    }
    definedByClass.set(cls, definedProps);
    opaqueByClass.set(cls, solveOpaqueSet(declsByProp, unsafe, (p) => nonInheriting.has(p) || baseSet.has(p), definedProps));
  }

  for (const { rule, classes } of ruleMeta) {
    let opaqueProps, definedProps;
    if (!classes.length) {
      opaqueProps = new Set();
      definedProps = registeredProps;
    } else if (classes.length === 1) {
      opaqueProps = opaqueByClass.get(classes[0]) ?? new Set();
      definedProps = definedByClass.get(classes[0]) ?? registeredProps;
    } else {
      const sets = classes.map((c) => opaqueByClass.get(c) ?? new Set());
      opaqueProps = new Set([...sets[0]].filter((p) => sets.every((s) => s.has(p))));
      const dSets = classes.map((c) => definedByClass.get(c) ?? registeredProps);
      definedProps = new Set([...dSets[0]].filter((p) => dSets.every((s) => s.has(p))));
    }
    rule.walkDecls((d) => {
      if (d.prop === 'src' || d.value.includes('data:') || (!d.value.includes('/1)') && !d.value.includes('/alpha)'))) return;
      d.value = rewriteRedundantAlphaExpr(d.value, opaqueProps, definedProps);
    });
  }
}

export function minifyAst(root) {
  const precOf = (n) => {
    for (let p = n.parent; p; p = p.parent) {
      const s = p.type === 'rule' ? p.selector : p.type === 'atrule' && p.name === 'function' ? p.params : '';
      if (!s) continue;
      // Rounding the blue and cyan double roots to six figures moves the
      // decision across both sides of a split interval.
      if (s.includes('color-extract') || s.includes('screen-edge')) return 0;
      if (s.includes('rec2100') || s.includes('bt2390') || s.includes('ictcp') || s.includes('jzazbz') || s.includes('jzczhz') || s.includes('contrast-score')) return 7;
      if (s.includes('okhsl') || s.includes('okhsv') || s.includes('--gamut--ok-') || s.includes('fit-screen') || s.includes('--gamut--fit-') || s.includes('--gamut--ray-') || s.includes('--gamut--ad-') || s.includes('--gamut--step-')) return 6;
    }
    if (n.value && (n.value.includes('.39633') || n.value.includes('-.10556'))) return 6;
    return 5;
  };
  const minifyExpr = (raw, { prec = 5 } = {}) => {
    let v = raw.replace(/\s+/g, ' ').replace(/,\s+/g, ',').replace(/\(\s+/g, '(').replace(/\s+\)/g, ')').trim();
    v = v
      .replace(/(?<![\w.])0(\.\d+)/g, (_, m) => m)
      .replace(/(?<![\w.])\.0001(?![\d])/g, '1e-4')
      .replace(/(?<![\w.])\.00001(?![\d])/g, '1e-5')
      .replace(/(?<![\w.])\.000001(?![\d])/g, '1e-6')
      .replace(/(?<![\w.])\.000000000001(?![\d])/g, '1e-12')
      .replace(/(?<![\w.])100000(?![\d])/g, '1e5')
      .replace(/(?<![\w.])1000000(?![\d])/g, '1e6')
      .replace(/ \/ /g, '/')
      .replace(/; else: /g, ';else:')
      .replace(/; style\(/g, ';style(')
      .replace(/style\((--[\w-]+):\s+/g, 'style($1:')
      .replace(/\):\s+/g, '):')
      .replace(/\bcolor-mix\(in oklab,/g, 'color-mix(')
      .replace(/\bcolor-mix\(in xyz-d65,/g, 'color-mix(in xyz,')
      .replace(/\bcolor\(xyz-d65 /g, 'color(xyz ')
      .replace(/\) xyz-d65 (?=[xyz0-9.(-]|calc|max|min|clamp|none|var)/g, ') xyz ')
      .replace(/style\((--[\w-]+):rgba\(0,0,0,0\)\)/g, 'style($1:rgba(0, 0, 0, 0))');
    if (prec > 0) {
      const re = prec >= 7 ? /(?<![\w.])(\.\d{8,}|[1-9]\d{0,5}\.\d+)(?![\w])/g : /(?<![\w.])(\.\d{6,}|[1-9]\d{0,3}\.\d+)(?![\w])/g;
      v = v.replace(re, (m) => {
        const r = String(+Number(m).toPrecision(prec)).replace(/^0\./, '.');
        return !r.includes('e') && r.length < m.length ? r : m;
      });
    }
    v = v.replace(/ \* /g, '*')
      .replace(/ \+ -(?=\d|\.)/g, ' - ')
      .replace(/ - -(?=\d|\.)/g, ' + ')
      .replace(/(?<![\d.\w-])1\*(?=[a-z(])/gi, '');
    return flattenMathParens(peephole(v), prec);
  };
  root.walk((n) => {
    if (n.type === 'decl') {
      n.raws.before = '';
      n.raws.between = ':';
      if (n.prop === 'src' || n.value.includes('data:')) return;
      n.value = minifyExpr(n.value, { prec: precOf(n), protectMatrix: true });
    } else if (n.type === 'rule') {
      n.raws.before = '\n';
      n.raws.between = '';
      n.raws.after = '';
      n.raws.semicolon = false;
      n.selector = n.selector.replace(/\s*,\s*/g, ',').replace(/\s+/g, ' ').trim();
    } else if (n.type === 'atrule') {
      n.raws.before = '\n';
      n.raws.between = '';
      n.raws.after = '';
      n.raws.semicolon = false;
      if (n.name === 'function') {
        const open = n.params.indexOf('('), close = n.params.lastIndexOf(')');
        if (open >= 0 && close > open) {
          const head = n.params.slice(0, open + 1);
          const inner = minifyExpr(n.params.slice(open + 1, close), { prec: precOf({ parent: n }), protectMatrix: true }).replace(/:\s+/g, ':');
          const tail = n.params.slice(close).replace(/\s+/g, ' ').trimEnd();
          n.params = `${head}${inner}${tail}`;
        } else {
          n.params = n.params.replace(/:\s+/g, ':');
        }
      } else if (n.name === 'container' || n.name === 'media') {
        n.params = minifyExpr(n.params, { prec: 5, protectMatrix: false }).replace(/:\s+/g, ':');
      } else if (n.name === 'supports') {
        n.params = n.params.replace(/\s+/g, ' ').replace(/\(\s+/g, '(').replace(/\s+\)/g, ')').replace(/,\s+/g, ',').replace(/:\s+/g, ':').replace(/ \/ /g, '/').replace(/style\((--[\w-]+):\s+/g, 'style($1:').trim();
      }
    }
  });
}

function collectFnLocalInfos(root, fnNames) {
  const fnInfos = [], byName = new Map();
  root.walkAtRules('function', (a) => {
    const name = a.params.match(/^(--[\w-]+)/)?.[1] ?? '';
    const params = extractParamNames(a.params);
    const decls = new Set(), uncondDecls = new Set(), styleQueried = new Set(), ownFree = new Set(), calls = new Set();
    const innerSupports = a.nodes?.filter((n) => n.type === 'atrule' && n.name === 'supports');
    const bodyBox = innerSupports?.length === 1 ? innerSupports[0] : a;
    for (const n of a.nodes ?? []) if (n.type === 'decl' && n.prop.startsWith('--')) uncondDecls.add(n.prop);
    for (const n of bodyBox.nodes ?? []) if (n.type === 'decl' && n.prop.startsWith('--')) uncondDecls.add(n.prop);
    for (const m of a.params.slice(name.length).matchAll(/style\(\s*(--[\w-]+)/g)) styleQueried.add(m[1]);
    a.walkDecls((d) => {
      if (d.prop.startsWith('--')) decls.add(d.prop);
      for (const m of d.value.matchAll(/style\(\s*(--[\w-]+)/g)) styleQueried.add(m[1]);
    });
    a.walkAtRules('container', (c) => {
      for (const m of c.params.matchAll(/style\(\s*(--[\w-]+)/g)) styleQueried.add(m[1]);
    });
    const scanText = (txt) => {
      for (const m of txt.matchAll(/(?:var|style)\(\s*(--[\w-]+)/g)) {
        if (m[1].startsWith('--gamut--') && !params.has(m[1]) && !decls.has(m[1])) ownFree.add(m[1]);
      }
      for (const m of txt.matchAll(/(?<![\w-])(--[\w-]+)\(/g)) {
        if (m[1] !== name && fnNames.has(m[1])) calls.add(m[1]);
      }
    };
    scanText(a.params.slice(name.length));
    a.walkDecls((d) => scanText(d.value));
    const info = { idx: fnInfos.length, a, name, params, decls, uncondDecls, styleQueried, ownFree, calls };
    fnInfos.push(info);
    if (name) byName.set(name, info);
  });
  return { fnInfos, byName };
}

function groupFnCallComponents(fnInfos, byName) {
  const hasFreeRead = new Map();
  const reachesFree = (info, seen = new Set()) => {
    if (hasFreeRead.has(info.idx)) return hasFreeRead.get(info.idx);
    if (info.ownFree.size > 0) { hasFreeRead.set(info.idx, true); return true; }
    if (seen.has(info.idx)) return false;
    seen.add(info.idx);
    for (const c of info.calls) {
      const ci = byName.get(c);
      if (ci && reachesFree(ci, seen)) { hasFreeRead.set(info.idx, true); return true; }
    }
    hasFreeRead.set(info.idx, false);
    return false;
  };
  for (const info of fnInfos) reachesFree(info);
  const parent = fnInfos.map((_, i) => i);
  const find = (x) => (parent[x] === x ? x : (parent[x] = find(parent[x])));
  const unite = (x, y) => { const rx = find(x), ry = find(y); if (rx !== ry) parent[ry] = rx; };
  for (const info of fnInfos) {
    for (const c of info.calls) {
      const ci = byName.get(c);
      if (ci && hasFreeRead.get(ci.idx)) unite(info.idx, ci.idx);
    }
  }
  const comps = new Map();
  for (const info of fnInfos) {
    const r = find(info.idx);
    if (!comps.has(r)) comps.set(r, []);
    comps.get(r).push(info);
  }
  return comps;
}

const FN_LOCAL_AL = 'abcdefghijklmnopqrstuvwxyz0123456789';
const encFnLocal = (i) => (i < 36 ? FN_LOCAL_AL[i] : FN_LOCAL_AL[Math.floor((i - 36) / 36)] + FN_LOCAL_AL[(i - 36) % 36]);

function renameFnLocalGroup(group, { fnNames, classNames, propNames, localPrefix, samePrefix, hintMap }) {
  const compBound = new Set(), compFree = new Set(), compStyle = new Set(), compCondBound = new Set();
  for (const info of group) {
    for (const x of info.params) compBound.add(x);
    for (const x of info.decls) {
      compBound.add(x);
      if (!info.params.has(x) && !info.uncondDecls.has(x)) compCondBound.add(x);
    }
    for (const x of info.styleQueried) compStyle.add(x);
  }
  const calleeFree = new Set();
  for (const info of group) for (const x of info.ownFree) {
    if (!compBound.has(x)) compFree.add(x);
    else calleeFree.add(x);
  }
  const locals = [...compBound].filter((x) => x.startsWith('--gamut--') && !fnNames.has(x) && !compFree.has(x) && !classNames.has(x));
  if (!locals.length) return;
  const s = group.map((g) => g.a.toString()).join('\n');
  if (!samePrefix && localPrefix === '--') {
    const freeList = locals.filter((l) => calleeFree.has(l));
    const countIn = (txt, list) => {
      const cnt = new Map(), fp = new Map();
      for (const m of txt.matchAll(/--gamut--[\w-]+/g)) {
        const n = m[0];
        cnt.set(n, (cnt.get(n) ?? 0) + 1);
        if (!fp.has(n)) fp.set(n, m.index);
      }
      return list.slice().sort((x, y) => (cnt.get(y) ?? 0) - (cnt.get(x) ?? 0) || (fp.get(x) ?? 1e9) - (fp.get(y) ?? 1e9) || (x < y ? -1 : 1));
    };
    const freeMap = new Map();
    const sortedFree = countIn(s, freeList);
    // These six public weight arguments can be read by private color-mix
    // kernels through dynamic scope. Preserve their published 0.2.1 names
    // even when an optimization changes their relative frequency.
    const colorMix = group.find(info => info.name === '--gamut-color-mix');
    const weightNames = ['--_c', '--_e', '--_f', '--_g', '--_d', '--_h'];
    if (colorMix) {
      const params = [...colorMix.params];
      for (const [i, target] of weightNames.entries()) {
        const input = params[2 * i + 1];
        if (calleeFree.has(input)) freeMap.set(input, target);
      }
    }
    const occupied = new Set(freeMap.values());
    let suffix = 0;
    for (const local of sortedFree) {
      if (freeMap.has(local)) continue;
      let name;
      do { name = `--_${encFnLocal(suffix++)}`; } while (occupied.has(name));
      freeMap.set(local, name);
      occupied.add(name);
    }
    for (const info of group) {
      const fnText = info.a.toString();
      const fnPriv = [...new Set([...info.params, ...info.decls])].filter((x) => x.startsWith('--gamut--') && !fnNames.has(x) && !compFree.has(x) && !classNames.has(x) && !calleeFree.has(x));
      const usedSafe = new Set();
      for (const x of [...info.params, ...info.decls]) {
        if (!x.startsWith('--gamut--') && x.startsWith('--')) usedSafe.add(x.slice(2));
      }
      const map = new Map(freeMap);
      const fnPrivSet = new Set(fnPriv);
      const fp = new Map();
      for (const m of fnText.matchAll(/--gamut--[\w-]+/g)) {
        if (!fp.has(m[0])) fp.set(m[0], m.index);
      }
      const pFirst = [...info.params].filter((x) => fnPrivSet.has(x));
      const restPos = fnPriv.filter((x) => !info.params.has(x)).sort((x, y) => (fp.get(x) ?? 1e9) - (fp.get(y) ?? 1e9) || (x < y ? -1 : 1));
      let idxSafe = 0;
      for (const l of [...pFirst, ...restPos]) {
        let suf;
        do { suf = encFnLocal(idxSafe++); } while (usedSafe.has(suf) || suf.startsWith('_') || `--${suf}` === '--store-fn-invalid');
        map.set(l, `--${suf}`);
        usedSafe.add(suf);
      }
      const rep = (t) => t.replace(/--gamut--[\w-]+/g, (m) => map.get(m) ?? m);
      info.a.params = info.name + rep(info.a.params.slice(info.name.length));
      info.a.walkDecls((d) => { d.prop = map.get(d.prop) ?? d.prop; d.value = rep(d.value); });
    }
    return;
  }
  const firstPos = new Map();
  for (const l of locals) {
    const m = s.match(new RegExp(`${l}(?![\\w-])`));
    firstPos.set(l, m ? m.index : 1e9);
  }
  locals.sort((x, y) => firstPos.get(x) - firstPos.get(y) || (x < y ? -1 : x > y ? 1 : 0));
  const canShare = (l, suf) => Boolean(samePrefix) && !compCondBound.has(l) && !(compStyle.has(l) && propNames.has(`--gamut--${suf}`));
  const map = new Map(), usedSame = new Set(), usedSafe = new Set(), usedFree = new Set();
  for (const x of compBound) {
    if (!x.startsWith('--gamut--') && x.startsWith(localPrefix)) usedSafe.add(x.slice(localPrefix.length));
  }
  for (const l of locals) {
    const hint = hintMap?.get(l);
    if (!hint) continue;
    if (canShare(l, hint)) {
      if (!hint.startsWith('_') && !usedSame.has(hint) && !fnNames.has(`--gamut--${hint}`) && !compFree.has(`--gamut--${hint}`)) {
        map.set(l, `${samePrefix}${hint}`);
        usedSame.add(hint);
      }
    } else if (calleeFree.has(l)) {
      if (!usedFree.has(hint)) { map.set(l, `--gamut---${hint}`); usedFree.add(hint); }
    } else if (!usedSafe.has(hint)) {
      map.set(l, `${localPrefix}${hint}`);
      usedSafe.add(hint);
    }
  }
  let idxSame = 0, idxSafe = 0, idxFree = 0;
  for (const l of locals) {
    if (map.has(l)) continue;
    if (Boolean(samePrefix) && !compCondBound.has(l)) {
      let suf;
      do { suf = encFnLocal(idxSame++); } while (usedSame.has(suf) || fnNames.has(`--gamut--${suf}`) || compFree.has(`--gamut--${suf}`) || propNames.has(`--gamut--${suf}`));
      map.set(l, `${samePrefix}${suf}`);
      usedSame.add(suf);
    } else if (calleeFree.has(l)) {
      let suf;
      do { suf = encFnLocal(idxFree++); } while (usedFree.has(suf));
      map.set(l, `--gamut---${suf}`);
      usedFree.add(suf);
    } else {
      let suf;
      do { suf = encFnLocal(idxSafe++); } while (usedSafe.has(suf) || `${localPrefix}${suf}` === '--store-fn-invalid' || `${localPrefix}${suf}`.startsWith('--_csstools-'));
      map.set(l, `${localPrefix}${suf}`);
      usedSafe.add(suf);
    }
  }
  const rep = (t) => t.replace(/--gamut--[\w-]+/g, (m) => map.get(m) ?? m);
  for (const info of group) {
    info.a.params = info.name + rep(info.a.params.slice(info.name.length));
    info.a.walkDecls((d) => { d.prop = map.get(d.prop) ?? d.prop; d.value = rep(d.value); });
  }
}

// Graph-align strictly-local `--<a..z0..9>` declaration names across standalone `@function` definitions
// by structural RHS signature so shared math across function families uses identical local names for Brotli.
function alignFnLocalsForBrotli(root, fnNames) {
  const sigUsers = new Map();
  const fnInfos = [];
  root.walkAtRules('function', (a) => {
    const nm = a.params.match(/^(--[\w-]+)/)?.[1];
    if (!nm || nm.startsWith('--gamut--')) return;
    const pNames = new Set();
    const open = a.params.indexOf('(');
    const close = a.params.lastIndexOf(')');
    if (open >= 0 && close > open) {
      for (const m of a.params.slice(open + 1, close).matchAll(/(--[\w-]+)/g)) pNames.add(m[1]);
    }
    // Collect all custom properties declared unconditionally or conditionally inside this function
    const declProps = new Set();
    const localSig = new Map();
    const declOrder = [];
    const seenRead = new Set();
    a.walkDecls((d) => {
      if (d.prop.startsWith('--')) declProps.add(d.prop);
      for (const m of d.value.matchAll(/(--[\w-]+)(?![\w-(])/g)) seenRead.add(m[1]);
    });
    // Only rename strictly-local short `--[a-z0-9]+` names (never params, never `--_*` cross-call free vars, never `--gamut-*`)
    const eligible = new Set();
    for (const p of declProps) {
      if (/^--[a-z0-9]+$/.test(p) && !pNames.has(p) && !fnNames.has(p)) eligible.add(p);
    }
    const used = new Set([...pNames]);
    for (const r of seenRead) if (!eligible.has(r)) used.add(r);
    a.walkDecls((d) => {
      if (!eligible.has(d.prop) || localSig.has(d.prop)) return;
      const norm = d.value
        .replace(/--gamut--d[cn]\d+\(/g, '--gamut--d(')
        .replace(/var\((--[\w-]+)(?=[,)])/g, (_, v) => (pNames.has(v) ? `P${v}` : localSig.has(v) ? `L${localSig.get(v).slice(0, 24)}` : `V${v}`));
      localSig.set(d.prop, norm);
      declOrder.push(d.prop);
      if (!sigUsers.has(norm)) sigUsers.set(norm, new Set());
      sigUsers.get(norm).add(nm);
    });
    if (declOrder.length) fnInfos.push({ a, nm, localSig, declOrder, used, map: new Map() });
  });
  const infoByName = new Map(fnInfos.map((x) => [x.nm, x]));
  const sharedSigs = [...sigUsers.entries()]
    .filter(([, s]) => s.size >= 2)
    .sort((a, b) => b[1].size - a[1].size || b[0].length - a[0].length || (a[0] < b[0] ? -1 : 1));
  for (const [sig, fnSet] of sharedSigs) {
    for (let sl = 0; ; sl++) {
      const cand = `--${encFnLocal(sl)}`;
      if (cand.startsWith('--_') || cand === '--store-fn-invalid') continue;
      let ok = true;
      for (const fnName of fnSet) {
        if (infoByName.get(fnName).used.has(cand)) { ok = false; break; }
      }
      if (!ok) continue;
      for (const fnName of fnSet) {
        const inf = infoByName.get(fnName);
        for (const prop of inf.declOrder) {
          if (inf.localSig.get(prop) === sig && !inf.map.has(prop)) {
            inf.map.set(prop, cand);
            inf.used.add(cand);
            break;
          }
        }
      }
      break;
    }
  }
  for (const inf of fnInfos) {
    let sl = 0;
    for (const prop of inf.declOrder) {
      if (inf.map.has(prop)) continue;
      let cand;
      do { cand = `--${encFnLocal(sl++)}`; } while (inf.used.has(cand) || cand.startsWith('--_') || cand === '--store-fn-invalid');
      inf.map.set(prop, cand);
      inf.used.add(cand);
    }
    const rep = (t) => t.replace(/--[a-z0-9]+(?![\w-(])/g, (m) => inf.map.get(m) ?? m);
    inf.a.walkDecls((d) => {
      d.prop = inf.map.get(d.prop) ?? d.prop;
      d.value = rep(d.value);
    });
  }
}

// Compact purely function-local private variables to a shared per-function pool.
export function compactFnLocals(root, { localPrefix = '--gamut---', samePrefix = '--gamut---_', hintMap = null, classProps = null } = {}) {
  optimizeFnSheet(root);
  pruneDeadFunctions(root);
  inlineSingleUseFn(root);
  const fnNames = new Set(), classNames = new Set(), propNames = new Set(classProps ?? []);
  root.walkAtRules('function', (a) => { const m = a.params.match(/^(--[\w-]+)/); if (m) fnNames.add(m[1]); });
  root.walkAtRules('property', (a) => propNames.add(a.params.trim()));
  root.walkRules((r) => {
    for (let p = r.parent; p && p.type !== 'root'; p = p.parent) if (p.type === 'atrule' && p.name === 'function') return;
    for (const m of r.toString().matchAll(/--gamut--[\w-]+/g)) classNames.add(m[0]);
  });
  const { fnInfos, byName } = collectFnLocalInfos(root, fnNames);
  const comps = groupFnCallComponents(fnInfos, byName);
  for (const group of comps.values()) {
    renameFnLocalGroup(group, { fnNames, classNames, propNames, localPrefix, samePrefix, hintMap });
  }
  if (!samePrefix && localPrefix === '--') {
    minifyAst(root);
    stripNestedCalc(root);
    runAstHopOpt(root);
    minifyAst(root);
    alignFnLocalsForBrotli(root, fnNames);
    materializeTypedFnLocals(root);
    orderFnForBrotli(root, (s) => compactPrivates(s, { outPrefix: '--gamut--_' }));
  }
}

// Pool purely-local unregistered private variables across mutually exclusive same-bank parts.
// A variable is eligible iff every occurrence belongs to one exclusive unit, it is unregistered/unpinned,
// has no fallback/style()/@-rule reference, and every read rule is dominated by a non-keyword definition on the same unit.
export function poolPrivateLocals(root, exclusiveGroups, { pin = null } = {}) {
  if (!exclusiveGroups || exclusiveGroups.size < 2) return;
  hoistPostInlineColorCse(root, {
    groups: exclusiveGroups,
    minCseTerms: 18,
    maxCse: 12,
    skipCse: (_sub, sel) => /\.(?:gamut-)?(?:ciede2000-fit|cam16-fit|minde-3d)(?![\w-])/.test(sel ?? ''),
  });
  const isPinnedByCaller = typeof pin === 'function' ? pin : pin ? (n) => pin.has(n) : () => false;
  const isPinned = (n) => n.startsWith('--gamut---')
    || isPinnedByCaller(n)
    || /^--gamut--cx-(?:qh|ql|E|sg)[xyz]$/.test(n)
    || n.startsWith('--gamut--b4-q')
    || n === '--gamut--mt-yf'
    || n === '--gamut--mx-c1';
  const regs = new Set();
  const unsafe = new Set();
  root.walkAtRules((a) => {
    if (a.name === 'property') regs.add(a.params.trim());
    if (a.name === 'container' || a.name === 'media' || a.name === 'supports') {
      for (const m of a.params.matchAll(/--gamut--[\w-]+/g)) unsafe.add(m[0]);
    }
    if (a.name === 'keyframes' || a.name === 'function') {
      for (const m of a.toString().matchAll(/--gamut--[\w-]+/g)) unsafe.add(m[0]);
    }
  });
  const unitOfRule = (selector) => {
    const sels = selector.split(',').map((s) => s.trim());
    const units = new Set();
    const classes = new Set();
    for (const s of sels) {
      if (/[\s>+~]/.test(s)) return null;
      const ms = [...s.matchAll(/\.(gamut-[a-z0-9-]+)(?![\w-])/g)].map((m) => m[1]).filter((c) => exclusiveGroups.has(c));
      if (!ms.length) return null;
      const uSet = new Set(ms.map((c) => exclusiveGroups.get(c)[1]));
      if (uSet.size !== 1) return null;
      const u = [...uSet][0];
      units.add(u);
      for (const c of ms) classes.add(c);
    }
    if (units.size !== 1) return null;
    const cls0 = [...classes][0];
    return { bank: exclusiveGroups.get(cls0)[0], unit: [...units][0], classes };
  };
  const CSS_WIDE = /^(?:initial|inherit|unset|revert|revert-layer)$/i;
  const touches = new Map();
  const hasFallback = new Set();
  const addTouch = (p, u) => { if (!touches.has(p)) touches.set(p, new Set()); touches.get(p).add(u); };
  const ruleInfos = [];
  const bareDefs = new Map(); // unit -> Map<prop, Array<{ classes: Set, chain: string[] }>>
  root.walkRules((r) => {
    for (let p = r.parent; p && p.type !== 'root'; p = p.parent) {
      if (p.type === 'atrule' && (p.name === 'keyframes' || p.name === 'function')) return;
    }
    const info = unitOfRule(r.selector);
    const chain = atChainOf(r).filter((c) => !c.startsWith('layer:'));
    const defs = new Set();
    const reads = new Set();
    const sels = r.selector.split(',').map((s) => s.trim());
    const bareClasses = new Set();
    const allBare = sels.every((s) => {
      const m = s.match(/^\.(gamut-[a-z0-9-]+)$/);
      if (!m) return false;
      bareClasses.add(m[1]);
      return true;
    });
    r.walkDecls((d) => {
      if (d.prop.startsWith('--gamut--')) {
        addTouch(d.prop, info ? info.unit : null);
        if (!CSS_WIDE.test(d.value.trim()) && !d.important) {
          defs.add(d.prop);
          if (info && allBare) {
            if (!bareDefs.has(info.unit)) bareDefs.set(info.unit, new Map());
            const m = bareDefs.get(info.unit);
            if (!m.has(d.prop)) m.set(d.prop, []);
            m.get(d.prop).push({ classes: bareClasses, chain });
          }
        }
      }
      for (const m of d.value.matchAll(/style\(\s*(--gamut--[\w-]+)/g)) unsafe.add(m[1]);
      for (const m of d.value.matchAll(/var\(\s*(--gamut--[\w-]+)\s*(,?)/g)) {
        if (m[2] === ',') hasFallback.add(m[1]);
        addTouch(m[1], info ? info.unit : null);
        reads.add(m[1]);
      }
      const stripped = d.value.replace(/var\(\s*--gamut--[\w-]+\s*(?:,|\))/g, '');
      for (const m of stripped.matchAll(/--gamut--[\w-]+/g)) unsafe.add(m[0]);
    });
    if (info) ruleInfos.push({ r, info, chain, chainSet: new Set(chain), defs, reads });
  });
  const countIn = new Map();
  for (const { r } of ruleInfos) {
    for (const m of r.toString().matchAll(/--gamut--[\w-]+/g)) countIn.set(m[0], (countIn.get(m[0]) ?? 0) + 1);
  }
  const byBankUnit = new Map(); // bank -> Map<unit, string[]>
  for (const [prop, unitSet] of touches) {
    if (regs.has(prop) || unsafe.has(prop) || hasFallback.has(prop) || isPinned(prop)) continue;
    if (unitSet.size !== 1) continue;
    const unit = [...unitSet][0];
    if (!unit) continue;
    let bank = null;
    let ok = true;
    const bds = bareDefs.get(unit)?.get(prop) ?? [];
    for (const ri of ruleInfos) {
      if (ri.info.unit !== unit) continue;
      bank = ri.info.bank;
      if (!ri.reads.has(prop) || ri.defs.has(prop)) continue;
      const dom = [...ri.info.classes].every((c) => bds.some((d) => d.classes.has(c) && d.chain.every((a) => ri.chainSet.has(a))));
      if (!dom) { ok = false; break; }
    }
    if (!ok || !bank) continue;
    if (!byBankUnit.has(bank)) byBankUnit.set(bank, new Map());
    const uMap = byBankUnit.get(bank);
    if (!uMap.has(unit)) uMap.set(unit, []);
    uMap.get(unit).push(prop);
  }
  const renameByUnit = new Map();
  for (const [bank, uMap] of byBankUnit) {
    if (uMap.size < 2) continue;
    for (const [unit, props] of uMap) {
      props.sort((a, b) => (countIn.get(b) ?? 0) - (countIn.get(a) ?? 0) || (a < b ? -1 : 1));
      const m = new Map();
      props.forEach((p, i) => m.set(p, `--gamut--lp_${bank}_${i}`));
      renameByUnit.set(unit, m);
    }
  }
  if (!renameByUnit.size) return;
  for (const { r, info } of ruleInfos) {
    const map = renameByUnit.get(info.unit);
    if (!map) continue;
    r.walkDecls((d) => {
      if (map.has(d.prop)) d.prop = map.get(d.prop);
      if (d.value.includes('--gamut--')) d.value = d.value.replace(/--gamut--[\w-]+/g, (m) => map.get(m) ?? m);
    });
  }
}

// Deterministic Huffman- and locality-aware bijective compaction of private --gamut--* identifiers.
export function compactPrivates(css, { outPrefix = '--gamut--', mapOut = null, boost = null, pin = null, alphabet = null } = {}) {
  const isPinnedByCaller = typeof pin === 'function' ? pin : pin ? (n) => pin.has(n) : () => false;
  const PINNED = (n) => n.startsWith('--gamut---')
    || isPinnedByCaller(n)
    || (outPrefix === '--gamut--' && (
      /^--gamut--cx-(?:qh|ql|E|sg)[xyz]$/.test(n) || n.startsWith('--gamut--b4-q')
      || n === '--gamut--mt-yf' || n === '--gamut--mx-c1'
    ));
  const freq = new Map(), firstPos = new Map(), pinned = new Set();
  for (const m of css.matchAll(/--gamut--[a-zA-Z0-9_-]+/g)) {
    const n = m[0];
    if (PINNED(n)) { pinned.add(n); continue; }
    freq.set(n, (freq.get(n) ?? 0) + 1);
    if (!firstPos.has(n)) firstPos.set(n, m.index);
  }
  const A1 = alphabet ?? 'abcdefghijklmnopqrstuvwxyz0123456789';
  const A2A = alphabet ?? 'abcdefghijklmnopqrstuvwxyz';
  const A2B = alphabet ?? 'abcdefghijklmnopqrstuvwxyz0123456789';
  const score = (n, c) => (boost?.has(n) ? c * 3 : c);
  const byFreq = [...freq.entries()].sort((a, b) => score(b[0], b[1]) - score(a[0], a[1]) || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const byHybrid = [
    ...byFreq.slice(0, A1.length).sort((a, b) => firstPos.get(a[0]) - firstPos.get(b[0])),
    ...byFreq.slice(A1.length).sort((a, b) => firstPos.get(a[0]) - firstPos.get(b[0])),
  ];
  const m2 = A2A.length * A2B.length;
  const enc = (idx) => {
    if (alphabet) {
      let word = '';
      do {
        word = alphabet[idx % alphabet.length] + word;
        idx = Math.floor(idx / alphabet.length) - 1;
      } while (idx >= 0);
      return word;
    }
    if (idx < A1.length) return A1[idx];
    idx -= A1.length;
    if (idx < m2) return A2A[Math.floor(idx / A2B.length)] + A2B[idx % A2B.length];
    idx -= m2;
    return A2A[Math.floor(idx / m2)] + A2B[Math.floor((idx % m2) / A2B.length)] + A2B[idx % A2B.length];
  };
  const applyOrder = (ordered) => {
    const map = new Map();
    let k = 0;
    for (const [name] of ordered) {
      let short;
      do { short = `${outPrefix}${enc(k++)}`; } while (pinned.has(short));
      map.set(name, short);
    }
    const renamed = css.replace(/--gamut--[a-zA-Z0-9_-]+/g, (n) => map.get(n) ?? n);
    const { rules, tail } = topRules(renamed);
    const propIdxs = rules.map((r, i) => (/^\s*@property\b/.test(r) ? i : -1)).filter((i) => i >= 0);
    const propSorted = propIdxs.slice().sort((a, b) => {
      const ra = rules[a], rb = rules[b];
      return ra.slice(ra.indexOf('{')).localeCompare(rb.slice(rb.indexOf('{'))) || ra.localeCompare(rb);
    });
    const out = rules.slice();
    propIdxs.forEach((pos, idx) => { out[pos] = rules[propSorted[idx]]; });
    return { map, text: out.join('') + tail };
  };
  let best = applyOrder(byHybrid);
  if (css.length >= 2000 && byFreq.length > A1.length) {
    const brLen = (s) => brotliCompressSync(Buffer.from(s), { params: { [zc.BROTLI_PARAM_QUALITY]: 11 } }).length;
    let bestBr = brLen(best.text);
    const byFirstPos = [...freq.entries()].sort((a, b) => firstPos.get(a[0]) - firstPos.get(b[0]) || (a[0] < b[0] ? -1 : 1));
    for (const candOrder of [byFirstPos, byFreq]) {
      const cand = applyOrder(candOrder);
      const sz = brLen(cand.text);
      if (sz < bestBr) { best = cand; bestBr = sz; }
    }
  }
  if (mapOut) {
    for (const [k0, v0] of best.map) mapOut.set(k0, v0);
    for (const n of pinned) if (!mapOut.has(n)) mapOut.set(n, n);
  }
  return best.text;
}

// The same names counted out from a later one: compactPrivates()'s order is kept, and only the digits a compressor sees
// change.
export function startNamesAt(css, first, { prefix, alphabet, pin = () => false, prioritySelector }) {
  const enc = (i) => { let word = ''; do { word = alphabet[i % alphabet.length] + word; i = Math.floor(i / alphabet.length) - 1; } while (i >= 0); return prefix + word; };
  const used = new Set(css.match(/--gamut--[\w-]+/g)), map = new Map();
  const names = [];
  for (let i = 0, left = [...used].filter((n) => n.startsWith(prefix) && !pin(n)).length; left > 0 && i < 1e4; i++) {
    const name = enc(i);
    if (pin(name)) continue;
    if (!used.has(name)) continue;
    names.push(name);
    left--;
  }
  // Reserve the shortest names for parts with a tight standalone budget.
  // Preserve the original order within each group and skip bank slots.
  if (prioritySelector) {
    const rules = css.split('\n').filter(line => line.includes(prioritySelector + '{'));
    const priority = new Set(rules.join('\n').match(/--gamut--[\w-]+/g));
    names.sort((a, b) => priority.has(b) - priority.has(a));
  }
  let next = first;
  for (const name of names) {
    while (pin(enc(next))) next++;
    map.set(name, enc(next++));
  }
  return css.replace(/--gamut--[\w-]+/g, (n) => map.get(n) ?? n);
}

export function wrapInLayer(css, layerName, postcss, { exclusiveGroups = null } = {}) {
  const root = postcss.parse(css);
  const hoistedDefs = [];
  root.walkAtRules((at) => {
    if ((at.name !== 'property' && at.name !== 'keyframes') || at.parent === root) return;
    if (at.parent?.type === 'atrule' && (at.parent.name === 'function' || (at.name === 'property' && at.parent.name === 'media'))) return;
    at.remove();
    hoistedDefs.push(at);
  });
  const animBlocks = [];
  root.walkAtRules('layer', (at) => {
    if (at.params.trim() !== 'gamutant-anim' || !at.nodes?.length || at.parent === root) return;
    const wrappers = [];
    for (let p = at.parent; p && p !== root; p = p.parent) {
      if (p.type === 'atrule') wrappers.unshift({ name: p.name, params: p.params });
    }
    const innerNodes = at.nodes.map((c) => c.clone());
    const parent = at.parent;
    at.remove();
    for (let p = parent; p && p !== root && p.nodes && p.nodes.length === 0;) {
      const up = p.parent;
      p.remove();
      p = up;
    }
    let wrapped = innerNodes;
    for (let i = wrappers.length - 1; i >= 0; i--) {
      const w = postcss.atRule({ name: wrappers[i].name, params: wrappers[i].params, raws: { before: '\n', between: '', after: '' } });
      w.append(...wrapped);
      wrapped = [w];
    }
    const topAnim = postcss.atRule({ name: 'layer', params: 'gamutant-anim', raws: { before: '\n', between: '', after: '' } });
    topAnim.append(...wrapped);
    animBlocks.push(topAnim);
  });
  const layerBlock = postcss.atRule({ name: 'layer', params: layerName });
  layerBlock.raws.before = '\n';
  layerBlock.raws.between = '';
  layerBlock.raws.after = '';
  const toMove = [];
  root.each((n) => {
    if (n.type === 'atrule' && n.name === 'layer' && n.params.trim() === layerName && n.nodes?.length) {
      toMove.push(...n.nodes);
      n.remove();
      return;
    }
    if (n.type === 'atrule' && ['layer', 'property', 'keyframes', 'function', 'charset', 'import', 'namespace'].includes(n.name)) return;
    if (n.type === 'atrule' && n.name === 'media' && n.nodes?.length && n.nodes.every((c) => c.type === 'atrule' && c.name === 'property')) return;
    toMove.push(n);
  });
  for (const n of toMove) {
    n.remove();
    layerBlock.append(n);
  }
  for (const d of hoistedDefs) root.append(d);
  if (animBlocks.length) {
    const mergedAnim = postcss.atRule({ name: 'layer', params: 'gamutant-anim', raws: { before: '\n', between: '', after: '' } });
    for (const ab of animBlocks) for (const c of ab.nodes) { c.remove(); mergedAnim.append(c); }
    coalesceSupports(mergedAnim, { exclusiveGroups });
    root.append(mergedAnim);
  }
  if (layerBlock.nodes.length) {
    coalesceSupports(layerBlock, { exclusiveGroups });
    root.append(layerBlock);
  }
  // Globally canonical lexicographic custom-property order across all rules eliminates Firefox Inner::eq
  // over-invalidation across independently built bundles and composed gamutant-all.css

  root.walkRules((rule) => {
    for (let p = rule.parent; p && p.type !== 'root'; p = p.parent) {
      if (p.type === 'atrule' && (p.name === 'keyframes' || p.name === 'function')) return;
    }
    const customs = [], indices = [];
    rule.nodes.forEach((n, i) => {
      if (n.type === 'decl' && n.prop.startsWith('--')) {
        customs.push(n);
        indices.push(i);
      }
    });
    if (customs.length < 2) return;
    const sorted = [...customs].sort((a, b) => (a.prop < b.prop ? -1 : a.prop > b.prop ? 1 : 0));
    if (sorted.every((n, i) => n === customs[i])) return;
    const nextNodes = [...rule.nodes];
    indices.forEach((idx, k) => { nextNodes[idx] = sorted[k]; });
    rule.nodes = nextNodes;
  });
  return root.toString().replace(/\n\s*\n/g, '\n').trim();
}

const PROP_DESC_ORDER = new Map([['syntax', 0], ['inherits', 1], ['initial-value', 2]]);

function canonicalizePropertyRule(at) {
  if (!at.nodes?.length) return '';
  const decls = at.nodes.filter((n) => n.type === 'decl');
  const others = at.nodes.filter((n) => n.type !== 'decl');
  for (const d of decls) {
    if (d.prop.toLowerCase() === 'syntax') {
      const m = d.value.trim().match(/^"([^"']*)"$/);
      if (m) d.value = `'${m[1]}'`;
    }
  }
  decls.sort((a, b) => {
    const oa = PROP_DESC_ORDER.get(a.prop.toLowerCase()) ?? 99;
    const ob = PROP_DESC_ORDER.get(b.prop.toLowerCase()) ?? 99;
    return oa - ob || a.prop.localeCompare(b.prop);
  });
  at.removeAll();
  for (const d of decls) at.append(d);
  for (const o of others) at.append(o);
  return decls.map((d) => `${d.prop.toLowerCase()}:${d.value}`).join(';');
}

function keyframeStructuralTemplate(at) {
  return at.nodes
    .map((n) => n.toString())
    .join('')
    .replace(/--[a-zA-Z0-9_-]+/g, '--_')
    .replace(/-?\d*\.?\d+(?:e[-+]?\d+)?/gi, '#');
}

export function canonicalizeAtRules(root, { sortProperties = true, sortKeyframes = true, groupFontFaces = false } = {}) {
  if (!root.nodes?.length) return { root, propertiesSorted: 0, keyframesSorted: 0, duplicatePropertiesPreserved: 0, duplicateKeyframesPreserved: 0 };
  const isHeaderPrelude = (n) => {
    if (n.type !== 'atrule') return false;
    const an = n.name.toLowerCase();
    return an === 'charset' || an === 'import' || an === 'namespace' || (an === 'layer' && (!n.nodes || n.nodes.length === 0));
  };
  let propertiesSorted = 0, duplicatePropertiesPreserved = 0, keyframesSorted = 0, duplicateKeyframesPreserved = 0;
  const propNodes = [];
  if (sortProperties) {
    const propCounts = new Map();
    for (const n of root.nodes) if (n.type === 'atrule' && n.name.toLowerCase() === 'property') {
      const pn = n.params.trim();
      propCounts.set(pn, (propCounts.get(pn) ?? 0) + 1);
    }
    const uniqueProps = [], dupProps = [];
    for (const n of [...root.nodes]) if (n.type === 'atrule' && n.name.toLowerCase() === 'property') {
      const pn = n.params.trim(), sig = canonicalizePropertyRule(n);
      n.remove();
      if (propCounts.get(pn) > 1) dupProps.push(n);
      else uniqueProps.push({ node: n, sig, name: pn });
    }
    if (uniqueProps.length > 0 || dupProps.length > 0) {
      const sigFreq = new Map();
      for (const u of uniqueProps) sigFreq.set(u.sig, (sigFreq.get(u.sig) ?? 0) + 1);
      uniqueProps.sort((a, b) => (sigFreq.get(b.sig) - sigFreq.get(a.sig)) || (a.sig < b.sig ? -1 : a.sig > b.sig ? 1 : 0) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      for (const u of uniqueProps) propNodes.push(u.node);
      for (const d of dupProps) propNodes.push(d);
      propertiesSorted = uniqueProps.length;
      duplicatePropertiesPreserved = dupProps.length;
    }
  }
  const kfNodes = [];
  if (sortKeyframes) {
    const kfCounts = new Map();
    for (const n of root.nodes) if (n.type === 'atrule' && /^(-webkit-)?keyframes$/i.test(n.name)) {
      const kn = `${n.name.toLowerCase()}:${n.params.trim()}`;
      kfCounts.set(kn, (kfCounts.get(kn) ?? 0) + 1);
    }
    const uniqueKfs = [], dupKfs = [];
    for (const n of [...root.nodes]) if (n.type === 'atrule' && /^(-webkit-)?keyframes$/i.test(n.name)) {
      const kn = `${n.name.toLowerCase()}:${n.params.trim()}`;
      n.remove();
      if (kfCounts.get(kn) > 1) dupKfs.push(n);
      else uniqueKfs.push({ node: n, tpl: keyframeStructuralTemplate(n), name: kn });
    }
    if (uniqueKfs.length > 0 || dupKfs.length > 0) {
      const tplFreq = new Map();
      for (const u of uniqueKfs) tplFreq.set(u.tpl, (tplFreq.get(u.tpl) ?? 0) + 1);
      uniqueKfs.sort((a, b) => (tplFreq.get(b.tpl) - tplFreq.get(a.tpl)) || (a.tpl < b.tpl ? -1 : a.tpl > b.tpl ? 1 : 0) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      for (const u of uniqueKfs) kfNodes.push(u.node);
      for (const d of dupKfs) kfNodes.push(d);
      keyframesSorted = uniqueKfs.length;
      duplicateKeyframesPreserved = dupKfs.length;
    }
  }
  const ffNodes = [];
  if (groupFontFaces) {
    for (const n of [...root.nodes]) if (n.type === 'atrule' && n.name.toLowerCase() === 'font-face') { n.remove(); ffNodes.push(n); }
  }
  let anchor = null;
  for (const n of root.nodes) { if (isHeaderPrelude(n)) anchor = n; else break; }
  const toInsert = [...propNodes, ...kfNodes];
  if (toInsert.length) {
    if (anchor) for (let i = toInsert.length - 1; i >= 0; i--) anchor.after(toInsert[i]);
    else for (let i = toInsert.length - 1; i >= 0; i--) root.prepend(toInsert[i]);
  }
  for (const ff of ffNodes) root.append(ff);
  return { root, propertiesSorted, keyframesSorted, duplicatePropertiesPreserved, duplicateKeyframesPreserved };
}

// Chromium 159.0.8154.59 tries a relative color's channel as a number, then as a percentage, then as the relative form
// (css/properties/css_color_function_parser.cc:246-271). The first two tries fail at the first channel keyword, and

// calc(l + .001) 4 calls of the calc parser, calc(.001 + l) 6, calc(.001 + max(.5, min(.2, l))) 18). So along the
// leading edge of a math expression the cheapest way to a channel keyword comes first: the argument of min(), max()
// and hypot(), the term of a sum (1 - l is written l*-1 + 1), the factor of a product. Nothing past the first
// keyword is touched.
const CHANNEL_LEAD = /^(?:alpha|[labchrgxyzsw])(?![\w(-])/;
const REORDERABLE = new Set(['min', 'max', 'hypot']);
const MATH_FN = new Set(['calc', 'min', 'max', 'clamp', 'hypot', 'sqrt', 'pow', 'log', 'exp', 'sin', 'cos', 'tan', 'atan2', 'atan', 'abs', 'sign', 'round', 'mod', 'rem']);
// How many terms are parsed before the first channel keyword; Infinity when there is none.
const leadCost = (s) => {
  let n = 0;
  for (const m of s.matchAll(/[\w-]*\(|[A-Za-z][\w-]*|[\d.]+(?:e-?\d+)?%?/g)) {
    if (CHANNEL_LEAD.test(m[0])) return n;
    if (m[0].startsWith('var(')) return Infinity;
    n++;
  }
  return Infinity;
};
const splitTop = (s, isSep) => {
  const parts = [];
  let depth = 0, start = 0, op = '';
  for (let k = 0; k < s.length; k++) {
    if (s[k] === '(') depth++;
    else if (s[k] === ')') depth--;
    else if (depth === 0) {
      const len = isSep(s, k);
      if (len) { parts.push({ op, text: s.slice(start, k) }); op = s.slice(k, k + len).trim(); start = k + len; k += len - 1; }
    }
  }
  parts.push({ op, text: s.slice(start) });
  return parts;
};
const sumSep = (s, k) => (s[k] === ' ' && (s[k + 1] === '+' || s[k + 1] === '-') && s[k + 2] === ' ' ? 3 : 0);
const mulSep = (s, k) => (s[k] === '*' || s[k] === '/' ? 1 : 0);
const cheapest = (items, ok = () => true) => {
  let best = 0;
  for (let k = 1; k < items.length; k++) if (ok(items[k]) && leadCost(items[k].text) < leadCost(items[best].text)) best = k;
  return best;
};
function leadExpr(expr) {
  if (CHANNEL_LEAD.test(expr) || leadCost(expr) === Infinity) return expr;
  const terms = splitTop(expr, sumSep);
  if (terms.length > 1) {
    // Keep leading subtraction as `a - ch` rather than rewriting to `ch*-1 + a`:
    // Dynamo measured `1 - r` 25.8% / 36.5% / 12.5% faster than `r*-1 + 1` in Chrome / WebKit / Firefox.
    const j = cheapest(terms, (t) => t.op === '+');
    if (j > 0) {
      const [lead] = terms.splice(j, 1);
      terms[0].op = '+';
      terms.unshift({ op: '', text: lead.text });
    }
    terms[0].text = leadExpr(terms[0].text);
    return terms.map((t, k) => (k ? ` ${t.op} ${t.text}` : t.text)).join('');
  }
  const factors = splitTop(expr, mulSep);
  if (factors.length > 1) {
    if (factors.every((x) => x.op !== '/')) {
      const j = cheapest(factors);
      if (j > 0) factors.unshift(...factors.splice(j, 1));
    }
    factors[0].text = leadExpr(factors[0].text);
    return factors.map((x, k) => (k ? `${factors[k].op === '/' ? '/' : '*'}${x.text}` : x.text)).join('');
  }
  const open = expr.indexOf('(');
  if (open < 0 || !expr.endsWith(')') || closing(expr, open + 1) !== expr.length) return expr;
  const name = expr.slice(0, open);
  if (name !== '' && !MATH_FN.has(name)) return expr;
  const args = splitTopCommas(expr.slice(open + 1, -1)).map((text) => ({ text }));
  if (REORDERABLE.has(name)) { const j = cheapest(args); if (j > 0) args.unshift(...args.splice(j, 1)); }
  args[0].text = leadExpr(args[0].text);
  return `${name}(${args.map((x) => x.text).join(',')})`;
}
// Every outermost math function of a value.
function leadMath(s) {
  let out = '', i = 0;
  const re = /(?<![\w-])(?:calc|min|max|clamp|hypot|sqrt|pow|log|exp|abs|sign|round|mod|rem)\(/g;
  for (let m; (m = re.exec(s));) {
    const close = closing(s, m.index + m[0].length);
    if (close < 0) break;
    out += s.slice(i, m.index) + leadExpr(s.slice(m.index, close));
    i = re.lastIndex = close;
  }
  return out + s.slice(i);
}
export function channelKeywordFirst(root) {
  root.walkDecls((d) => { const v = leadMath(d.value); if (v !== d.value) d.value = v; });
}
