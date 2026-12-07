// lanes: a pass over a part whose numbers live three to a color (build.mjs okhslFromPart): each step is a color whose
// channels are expressions over the numbers it gathers ($0, $1, $2). A gather mixes the colors a step reads; a color
// mixed as it is (bare) costs nothing more, since every engine keeps none in a registered color and color-mix() fills a
// channel from the color that has it; one whose other channels are in the way is first cut down to the numbers wanted
// (a relative color). allocate() puts each step's numbers in the channels that let the most gathers mix bare.
//   const { gather, place } = allocate(steps, source, fixed)   (fixed: steps whose channels stay as written)   steps: [[name, [[from, channel], ...], [expr, ...]], ...]
//   gather(name) -> the gathered color's CSS and the channel keyword of each $j; place(name) -> the channel of each output
const SPACE_KW = { 'xyz-d65': ['x', 'y', 'z'], oklab: ['l', 'a', 'b'] };
const perms = (k) => (k === 0 ? [[]] : [0, 1, 2].flatMap((c) => perms(k - 1).filter((p) => !p.includes(c)).map((p) => [c, ...p]))).filter((p) => p.length === k);
export function allocate(P, source, fixed = [], { space = 'xyz-d65', bounded = null } = {}) {
  const KW = SPACE_KW[space] ?? ['x', 'y', 'z'];
  const validPerm = (n, p) => !bounded || p.every((c, i) => c !== 0 || bounded.has(`${n}:${i}`));
  const initPerm = (n, len) => perms(len).find((p) => validPerm(n, p)) ?? Array.from({ length: len }, (_, i) => i);
  const at = new Map(P.map((p) => [p[0], p])), pos = new Map(P.map(([n, , outs]) => [n, fixed.includes(n) ? outs.map((_, i) => i) : initPerm(n, outs.length)]));
  // a step's gather: the colors it can mix bare (their channels apart, room left for the numbers cut from the rest)
  const plan = ([, ins]) => {
    const from = [...new Set(ins.map(([r]) => r))], bare = [], used = new Set();
    const need = (r) => new Set(ins.filter(([q]) => q === r).map(([, sl]) => sl)).size;
    if (from.length === 1 && from[0] !== 'in') return { bare: from, used: new Set(pos.get(from[0])) };
    for (const r of from.filter((x) => x !== 'in').sort((a, b) => pos.get(a).length - pos.get(b).length)) {
      const ch = pos.get(r); if (ch.some((c) => used.has(c))) continue;
      const restItems = [];
      for (const [q, sl] of ins) if (q !== r && !bare.includes(q) && !restItems.some(([a, b]) => a === q && b === sl)) restItems.push([q, sl]);
      const freeAfter = [0, 1, 2].filter((c) => !used.has(c) && !ch.includes(c));
      if (freeAfter.length < restItems.length) continue;
      if (bounded && freeAfter.includes(0) && restItems.length === freeAfter.length && !restItems.some(([q, sl]) => bounded.has(`${q}:${sl}`))) continue;
      bare.push(r); ch.forEach((c) => used.add(c));
    }
    return { bare, used };
  };
  const score = () => P.reduce((t, p) => t + plan(p).bare.length, 0);
  // each step's channels, tried every way while the count of bare colors grows
  let best = score();
  for (let changed = true; changed;) {
    changed = false;
    for (const [n, , outs] of P.filter(([x]) => !fixed.includes(x))) for (const p of perms(outs.length)) {
      if (!validPerm(n, p)) continue;
      const old = pos.get(n); pos.set(n, p); const s = score();
      if (s > best) { best = s; changed = true; } else pos.set(n, old);
    }
  }
  const gather = (name) => {
    const C = at.get(name), [, ins] = C, { bare, used } = plan(C), chan = [], parts = bare.map(source);
    const free = [0, 1, 2].filter((c) => !used.has(c)), cut = new Map();
    // Place bounded items into slot 0 first when space clamps slot 0 (oklab), leaving unbounded slots 1, 2 for unbounded items.
    const uniqueIns = [];
    ins.forEach(([r, sl], j) => {
      if (bare.includes(r)) { chan[j] = pos.get(r)?.[sl] ?? sl; return; }
      const k = `${r}:${sl}`; if (!uniqueIns.some((u) => u.k === k)) uniqueIns.push({ k, r, sl, b: !bounded || bounded.has(k) });
    });
    if (bounded) uniqueIns.sort((a, b) => Number(b.b) - Number(a.b));
    for (const u of uniqueIns) {
      const slot = u.b ? free.shift() : (free.find((c) => c !== 0) ?? free.shift());
      const idx = free.indexOf(slot); if (idx >= 0) free.splice(idx, 1);
      cut.set(u.k, [u.r, u.sl, slot]);
    }
    ins.forEach(([r, sl], j) => { if (!bare.includes(r)) chan[j] = cut.get(`${r}:${sl}`)[2]; });
    const by = new Map(); for (const [r, sl, c] of cut.values()) { if (!by.has(r)) by.set(r, []); by.get(r).push([sl, c]); }
    const fmtFrom = (src, chs) => (space === 'oklab' ? `oklab(from ${src} ${chs} / none)` : `color(from ${src} ${space} ${chs} / none)`);
    for (const [r, m] of by) {
      // the input color in place, or a step's numbers moved to the channels this gather has free
      const ident = r === 'in' && m.length === 3 && m.every(([sl, c]) => sl === c) && by.size === 1 && !parts.length;
      parts.push(ident ? source(r) : fmtFrom(source(r), [0, 1, 2].map((c) => { const f = m.find(([, cc]) => cc === c); return f ? KW[r === 'in' ? f[0] : pos.get(r)[f[0]]] : 'none'; }).join(' ')));
    }
    return { css: parts.reduce((a, b) => `color-mix(in ${space}, ${a}, ${b})`), chan: chan.map((c) => KW[c]) };
  };
  const extracts = P.reduce((t, p) => { const from = new Set(p[1].map(([r]) => r)); return t + from.size - plan(p).bare.length; }, 0);
  return { gather, place: (n) => pos.get(n), report: `${best} colors mixed bare, ${extracts} cut down` };
}

// 4-channel single-mix gather safe across Chrome 158, WebKit 26.4, and Firefox 161
//: Firefox rounds only the output alpha of color-mix()
// AFTER premultiplying and unpremultiplying the three color channels with exact unrounded float32 alpha.
// Packing a 4th scalar `t` in (0, 1] as A's alpha with B's alpha = 1 produces exact unrounded channels
// `(t * a_i + b_i) / (t + 1)` in all three engines, recovering 4 values in one color-mix() with 0 Q4 loss.
export function mix4Channel({ space = 'srgb-linear', aExpr, bExpr, weightExpr, alphaOut = '1' } = {}) {
  const fn = space === 'oklab' || space === 'oklch' ? space : `color`;
  const sp = fn === 'color' ? ` ${space}` : '';
  const aScaled = `${fn}(from ${aExpr}${sp} ${space === 'xyz-d65' || space === 'xyz-d50' ? 'x y z' : space === 'oklab' ? 'l a b' : 'r g b'} / calc(${weightExpr}))`;
  const bUnit = `${fn}(from ${bExpr}${sp} ${space === 'xyz-d65' || space === 'xyz-d50' ? 'x y z' : space === 'oklab' ? 'l a b' : 'r g b'} / 1)`;
  const mixed = `color-mix(in ${space}, ${aScaled}, ${bUnit})`;
  return alphaOut === 'raw' ? mixed : `${fn}(from ${mixed}${sp} ${space === 'xyz-d65' || space === 'xyz-d50' ? 'x y z' : space === 'oklab' ? 'l a b' : 'r g b'} / ${alphaOut})`;
}

// 4-lane allocator (3 unclamped float32 channels + hardware-clamped {0, 1} boolean alpha predicate;

export function allocate4(P, source, fixed = []) {
  const base = allocate(P.map(([n, ins, outs]) => [n, ins.filter(([, sl]) => sl < 3), outs.slice(0, 3)]), source, fixed);
  const place4 = (n) => {
    const row = P.find(([x]) => x === n);
    const ch = [...(base.place(n) ?? [])];
    if (row && row[2].length > 3) ch.push(3);
    return ch;
  };
  return { ...base, place: place4, kw: ['x', 'y', 'z', 'alpha'] };
}
