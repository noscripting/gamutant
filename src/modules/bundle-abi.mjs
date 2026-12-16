// Fixed cross-bundle register ABI and composition for gamutant's 6 independently built themed bundles.
// Each bundle compiles ONLY its own parts into a disjoint private namespace (`--gamut--<tag>*`) while pooling
// FL4 output-exclusive (`--gamut-out`) private registers into shared fixed-ABI slots (`--gamut--v*`), so:
//   1. Editing any part in one bundle changes 0 bytes in the other 5 bundles.
//   2. Any subset of bundles composes in any load order with 0 @property, @keyframes, or unregistered collisions.
//   3. gamutant-all.css is composed verbatim from the 6 independently built bundles.
import { existsSync, readFileSync } from 'node:fs';
import { pieces } from '../lib/fold.mjs';
import { ALL, BUNDLES, REGISTRY } from '../registry.mjs';

const pkgUrl = existsSync(new URL('../package.json', import.meta.url))
  ? new URL('../package.json', import.meta.url)
  : new URL('../../package.json', import.meta.url);
const { version: VERSION } = JSON.parse(readFileSync(pkgUrl, 'utf8'));
const FROM = Object.fromEntries(REGISTRY.map(({ part, from = [] }) => [part, from]));

export const BUNDLE_TAG = Object.freeze({
  core: 'c',
  spaces: 's',
  mix: 'm',
  analysis: 'a',
  contrast: 'k',
  spectral: 'e',
});

// Largest existing shared transparent-color and zero-number pools in the 0.2.1
// all.css ABI. Bank e is local to the extractor and has no shared descriptors.
const SHARED_CAPACITY = {
  o: { color: 20, num: 7 }, t: { color: 13, num: 0 },
  g: { color: 15, num: 0 }, e: { color: 0, num: 0 },
};

// Dedicated bank slots for amplified numbers (`modules/amplify.mjs`, `loose`): `<number>` comes first so Chrome
// matches numbers on try #1 (zero 66K-insn backtrack), while `initial-value: transparent` keeps invalid inputs IACVT
// for downstream numeric readers (SPEC FL5). Color slots (`v0..v19`, `t0..t12`) stay pure `<color>`.
export const BANK_SLOTS = Object.freeze({ o: { size: 20, either: 20 }, t: { size: 13, either: 13 } });
const LOOSE_NUM = '<number> | <color>';

export function sharedBankSlots(bank, extraRegisters = []) {
  const slots = { ...SHARED_CAPACITY[bank] };
  if (!Object.hasOwn(SHARED_CAPACITY, bank)) throw Error('Unknown gamutant register bank ' + bank);
  for (const reg of extraRegisters) {
    if (reg.inherits) continue;
    const kind = reg.syntax === '<color>' && reg.initial === 'transparent' ? 'color'
      : reg.syntax === '<number>' && reg.initial === '0' ? 'num' : null;
    if (kind) slots[kind] = Math.max(0, slots[kind] - 1);
  }
  return slots;
}

// Pinned cross-bundle & syntax-compiler ABI names (never renamed by banking, linking, or compaction).
export const FIXED_ABI_EXACT = new Set([
  '--gamut--res', '--gamut--cc', '--gamut--rb-o', '--gamut--rb-t', '--gamut--rb-d',
  '--gamut--p1', '--gamut--p2', '--gamut--p3',
  '--gamut--mt-yf', '--gamut--mx-c1', '--gamut--tgt', '--gamut--gma-tgt', '--gamut--fg-tgt',
]);

export const isFixedAbi = (n) => FIXED_ABI_EXACT.has(n)
  || /^--gamut--[vtg](?:[0-9]+|[mnpalsxbeur][0-9]+|z[0-9a-z]+_[0-9]+)$/.test(n)
  || /^--gamut--cx-(?:Ex|u[xyz])$/.test(n)
  || n.startsWith('--gamut--b4-q');

const ABI_LETTER = { o: 'v', t: 't', g: 'g' };
const normIni = (ini) => (ini ?? '').replace(/\s+/g, ' ').replace(/\s*\/\s*/g, '/').trim();

// Prefix-free deterministic slug for fixed-ABI `o`-group (`--gamut--v*`), `t`-group (`--gamut--t*`), and `g`-group (`--gamut--g*`) slots.
function abiPrefixFor(syn, ini, bank = 'o') {
  const b = bank === 't' ? 't' : bank === 'g' ? 'g' : 'v';
  const k = `${syn}|${normIni(ini)}`;
  const known = {
    '<color>|transparent': `--gamut--${b}`,
    '<number>|0': `--gamut--${b}n`,
    '<percentage>|0%': `--gamut--${b}p`,
    '<angle>|0deg': `--gamut--${b}a`,
    '<color>|color(srgb-linear 0 0 0/1)': `--gamut--${b}l`,
    '<color>|color(srgb 0 0 0/1)': `--gamut--${b}s`,
    '<color>|color(xyz-d65 0 0 0/1)': `--gamut--${b}x`,
    '<color>|black': `--gamut--${b}b`,
    '<number>|-1e30': `--gamut--${b}e`,
    '<number>|1': `--gamut--${b}u`,
    '<color>#|transparent': `--gamut--${b}r`,
  };
  if (known[k]) return known[k];
  let h = 2166136261;
  for (let i = 0; i < k.length; i++) h = Math.imul(h ^ k.charCodeAt(i), 16777619) >>> 0;
  return `--gamut--${b}z${h.toString(36)}_`;
}

// Pool private `inherits: false` @property registrations within one bundle:
//   - Every non-pinned property whose touching units ALL belong to FL4 bank `'o'` (`--gamut-out`) is graph-colored
//     by unit interference into the global fixed-ABI `--gamut--v*` pool (even for a single unit), so all 6 bundles
//     share identical `@property` descriptors without ever colliding across elements or bundles.
//   - Multi-unit non-`'o'` banks inside the same bundle (e.g. `'t'` in contrast) are pooled into `--gamut--<tag>t*`.
export function bankFixedAbi(chunks, { groups = {}, tag = 'x', pin = () => false, loose = new Set() } = {}) {
  const whole = chunks.join('\n');
  const props = new Map();
  for (const m of whole.matchAll(/@property\s+(--[\w-]+)\s*\{([^}]+)\}/g)) {
    const [, name, body] = m;
    const syn = body.match(/syntax:\s*(['"])([^'"]+)\1/)?.[2];
    const inh = body.match(/inherits:\s*(true|false)/)?.[1];
    const ini = body.match(/initial-value:\s*([^;]+)/)?.[1]?.trim();
    if (!props.has(name)) props.set(name, { syn, inh, ini });
  }
  const pinned = new Set([...props.keys()].filter((n) => pin(n) || isFixedAbi(n)));
  for (const [n, p] of props) {
    if (p.inh !== 'false' || !p.syn || p.syn === '*' || !p.ini) pinned.add(n);
  }

  const splitTopWord = (s, sep) => {
    const out = []; let d = 0, st = 0;
    for (let i = 0; i < s.length; i++) {
      const c = s[i];
      if (c === '(') d++; else if (c === ')') d--;
      else if (!d && s.startsWith(sep, i)) { out.push(s.slice(st, i)); st = i + sep.length; i = st - 1; }
    }
    out.push(s.slice(st));
    return out;
  };
  const closeParen = (s, open) => { let d = 0; for (let i = open; i < s.length; i++) { if (s[i] === '(') d++; else if (s[i] === ')' && !--d) return i; } return -1; };
  const squashCond = (s) => s.replace(/\s+/g, ' ').replace(/\s*([:(),])\s*/g, '$1').trim();
  const unwrapCond = (s) => { s = s.trim(); while (s.startsWith('(') && closeParen(s, 0) === s.length - 1 && /^\(\s*not\s/.test(s)) s = s.slice(1, -1).trim(); return s; };
  const chainTerms = (chain) => {
    const pos = new Set(), neg = new Set(), vals = new Map();
    for (const { name, params } of chain) {
      if (name !== 'supports' && name !== 'container' && name !== 'media') continue;
      if (name === 'container' && !/^\s*(?:style\(|not\s|\()/.test(params)) continue;
      if (splitTopWord(params, ' or ').length > 1) continue;
      for (let t of splitTopWord(params, ' and ')) {
        t = unwrapCond(t);
        const no = /^not\s/.test(t);
        if (no) t = unwrapCond(t.replace(/^not\s+/, ''));
        const key = `${name}:${squashCond(t)}`;
        (no ? neg : pos).add(key);
        const m = !no && name === 'container' && t.match(/^style\(\s*(--[\w-]+)\s*:\s*([a-z][\w-]*|-?\d*\.?\d+)\s*\)$/i);
        if (m) vals.set(m[1], m[2]);
      }
    }
    return { pos, neg, vals };
  };
  const chainsExclude = (a, b) => {
    for (const t of a.pos) if (b.neg.has(t)) return true;
    for (const t of b.pos) if (a.neg.has(t)) return true;
    for (const [p, v] of a.vals) if (b.vals.has(p) && b.vals.get(p) !== v) return true;
    return false;
  };

  const partNames = Object.keys(groups).sort((a, b) => b.length - a.length);
  const partRe = partNames.length
    ? new RegExp(`\\.(${partNames.map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})(?![\\w-])`, 'g')
    : null;
  const groupOf = (p) => (Array.isArray(groups[p]) ? groups[p][0] : groups[p]);
  const unitOf = (p) => (Array.isArray(groups[p]) ? groups[p][1] : p);
  const touches = new Map(), touchConds = new Map(), unitGroup = new Map();
  const condCache = new Map();
  const internCond = (chain) => {
    const k = chain.map((c) => `@${c.name} ${squashCond(c.params)}`).join('{');
    if (!condCache.has(k)) condCache.set(k, { k, terms: chainTerms(chain) });
    return condCache.get(k);
  };
  const touch = (n, p, cond) => {
    if (!props.has(n)) return;
    const u = unitOf(p);
    unitGroup.set(u, groupOf(p));
    if (!touches.has(n)) touches.set(n, new Set());
    touches.get(n).add(u);
    if (!touchConds.has(n)) touchConds.set(n, new Map());
    const um = touchConds.get(n);
    if (!um.has(u)) um.set(u, new Map());
    um.get(u).set(cond.k, cond.terms);
  };
  const scan = (src, chain = []) => {
    const cond = internCond(chain);
    for (const p of pieces(src)) {
      if (p.kind !== 'rule') continue;
      const t = p.text.trimStart();
      if (t.startsWith('@property')) continue;
      if (t.startsWith('@function')) {
        for (const m of t.matchAll(/style\(\s*(--[\w-]+)/g)) pinned.add(m[1]);
        continue;
      }
      if (t.startsWith('@keyframes')) { for (const m of t.matchAll(/(--[\w-]+)/g)) pinned.add(m[1]); continue; }
      const o = p.text.indexOf('{'), c = p.text.lastIndexOf('}');
      if (o < 0 || c < 0) continue;
      if (t.startsWith('@')) {
        // Queries in an at-rule can read an ancestor outside this unit.
        for (const m of t.slice(0, t.indexOf('{')).matchAll(/style\(\s*(--[\w-]+)/g)) pinned.add(m[1]);
        const am = t.slice(0, t.indexOf('{')).match(/^@([a-z-]+)\s*([\s\S]*)$/i);
        const nextChain = am ? [...chain, { name: am[1].toLowerCase(), params: am[2].trim() }] : chain;
        scan(p.text.slice(o + 1, c), nextChain);
        continue;
      }
      const sel = p.text.slice(0, o), body = p.text.slice(o + 1, c);
      // A direct if(style()) reads the current element. Only a simple part
      // class has an unambiguous owner for register interference.
      const subject = /^\.([\w-]+)$/.exec(sel.trim());
      if (!subject || !Object.hasOwn(groups, subject[1])) {
        for (const m of body.matchAll(/style\(\s*(--[\w-]+)/g)) pinned.add(m[1]);
      }
      const hit = partRe ? new Set([...sel.matchAll(partRe)].map((m) => m[1])) : new Set();
      for (const m of body.matchAll(/(--[\w-]+)/g)) {
        const n = m[1];
        if (!props.has(n)) continue;
        if (!hit.size) pinned.add(n);
        else for (const h of hit) touch(n, h, cond);
      }
    }
  };
  scan(whole);

  const existing = new Set([...whole.matchAll(/--[\w-]+/g)].map((m) => m[0]));
  const rename = new Map(), slots = new Map();
  const registerSlot = (slot, syn, ini) => {
    if (!slots.has(slot)) {
      slots.set(slot, `@property ${slot} { syntax: '${syn}'; inherits: false; initial-value: ${normIni(ini)}; }`);
    }
  };

  const nodesInterfere = (a, b) => {
    const ua = touchConds.get(a), ub = touchConds.get(b);
    if (!ua || !ub) return false;
    for (const [u, ca] of ua) {
      const cb = ub.get(u);
      if (!cb) continue;
      for (const ta of ca.values()) {
        for (const tb of cb.values()) {
          if (!chainsExclude(ta, tb)) return true;
        }
      }
    }
    return false;
  };

  // 1. Fixed-ABI global bank coloring: `'o'` (`--gamut--v*`), `'t'` (`--gamut--t*`), and `'g'` (`--gamut--g*`).
  //    Every non-pinned register whose touching units ALL belong to bank `'o'`, `'t'`, or `'g'` is
  //    DSATUR graph-colored by condition-aware unit interference into its global cross-bundle fixed-ABI bank.
  for (const bank of ['o', 't', 'g']) {
    const byDesc = new Map(), numeric = [];
    for (const [n, p] of props) {
      if (pinned.has(n) || rename.has(n)) continue;
      const ts = touches.get(n);
      if (!ts || !ts.size) continue;
      if ([...ts].every((u) => unitGroup.get(u) === bank)) {
        const own = `${p.syn}|${normIni(p.ini)}`;
        if (loose.has(n)) { numeric.push(n); continue; }
        const key = own;
        if (!byDesc.has(key)) byDesc.set(key, { syn: p.syn, ini: p.ini, nodes: [] });
        byDesc.get(key).nodes.push(n);
      }
    }
    for (const [, { syn, ini, nodes }] of [...byDesc].sort((a, b) => a[0].localeCompare(b[0]))) {
      const pre = abiPrefixFor(syn, ini, bank);
      const adj = new Map(nodes.map((n) => [n, new Set()]));
      for (let i = 0; i < nodes.length; i++) {
        for (let j = i + 1; j < nodes.length; j++) {
          if (nodesInterfere(nodes[i], nodes[j])) {
            adj.get(nodes[i]).add(nodes[j]);
            adj.get(nodes[j]).add(nodes[i]);
          }
        }
      }
      // Deterministic degree-first greedy coloring on the condition-aware interference graph;
      // switch to DSATUR whenever DSATUR uses strictly fewer slots (avoids gratuitous Brotli slot churn).
      const ordered = [...nodes].sort((a, b) =>
        adj.get(b).size - adj.get(a).size
        || touches.get(b).size - touches.get(a).size
        || (a < b ? -1 : a > b ? 1 : 0));
      const greedyColor = new Map();
      let greedyMax = -1;
      for (const n of ordered) {
        const used = new Set();
        for (const nb of adj.get(n)) if (greedyColor.has(nb)) used.add(greedyColor.get(nb));
        let c = 0;
        while (used.has(c) || (existing.has(`${pre}${c}`) && !slots.has(`${pre}${c}`))) c++;
        greedyColor.set(n, c);
        if (c > greedyMax) greedyMax = c;
      }
      const sat = new Map(nodes.map((n) => [n, new Set()]));
      const left = new Set(nodes);
      const dsaturColor = new Map();
      let dsaturMax = -1;
      while (left.size) {
        let best = null, bestSat = -1, bestDeg = -1, bestUnits = -1;
        for (const n of left) {
          const s = sat.get(n).size, d = adj.get(n).size, u = touches.get(n).size;
          if (
            s > bestSat
            || (s === bestSat && d > bestDeg)
            || (s === bestSat && d === bestDeg && u > bestUnits)
            || (s === bestSat && d === bestDeg && u === bestUnits && best !== null && n < best)
          ) {
            best = n; bestSat = s; bestDeg = d; bestUnits = u;
          }
        }
        left.delete(best);
        const used = sat.get(best);
        let c = 0;
        while (used.has(c) || (existing.has(`${pre}${c}`) && !slots.has(`${pre}${c}`))) c++;
        dsaturColor.set(best, c);
        if (c > dsaturMax) dsaturMax = c;
        for (const nb of adj.get(best)) if (left.has(nb)) sat.get(nb).add(c);
      }
      const chosen = dsaturMax < greedyMax ? dsaturColor : greedyColor;
      for (const [n, c] of chosen) {
        const slot = `${pre}${c}`, wide = BANK_SLOTS[bank] && pre === `--gamut--${ABI_LETTER[bank]}`;
        if (wide && c >= BANK_SLOTS[bank].size) throw new Error(`bankFixedAbi: ${n} needs slot ${c + 1} of bank ${bank}'s ${BANK_SLOTS[bank].size}`);
        rename.set(n, slot);
        registerSlot(slot, syn, ini);
      }
    }
    // Amplified (`loose`) numbers get dedicated `--gamut--[vtg]m*` slots typed `<number> | <color>` (number first)
    // with `initial-value: transparent`, colored by unit interference so every bundle shares one ABI with zero caps.
    const taken = new Map();
    for (const n of numeric.sort((a, b) => touches.get(b).size - touches.get(a).size || (a < b ? -1 : 1))) {
      const used = new Set([...taken].filter(([m]) => nodesInterfere(n, m)).map(([, c]) => c));
      let c = 0;
      const pre = `--gamut--${ABI_LETTER[bank]}m`;
      while (used.has(c) || (existing.has(`${pre}${c}`) && !slots.has(`${pre}${c}`))) c++;
      const slot = `${pre}${c}`;
      taken.set(n, c); rename.set(n, slot); registerSlot(slot, LOOSE_NUM, 'transparent');
    }
  }

  // 2. Intra-bundle multi-unit banks other than `'o'`/`'t'` (if any).
  const byGroup = new Map();
  for (const [n] of props) {
    if (pinned.has(n) || rename.has(n)) continue;
    const ts = touches.get(n);
    if (!ts || ts.size !== 1) continue;
    const u = [...ts][0], g = unitGroup.get(u);
    if (!g || g === 'o' || g === 't' || g === 'g' || g.startsWith('u_')) continue;
    if (!byGroup.has(g)) byGroup.set(g, new Map());
    if (!byGroup.get(g).has(u)) byGroup.get(g).set(u, []);
    byGroup.get(g).get(u).push(n);
  }
  let localSlugId = 0;
  const localSlugs = new Map();
  const localSlug = (syn, ini) => {
    const k = `${syn}|${normIni(ini)}`;
    if (!localSlugs.has(k)) localSlugs.set(k, `d${localSlugId++}_`);
    return localSlugs.get(k);
  };
  for (const [g, unitMap] of [...byGroup].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (unitMap.size < 2) continue;
    for (const [, list] of [...unitMap].sort((a, b) => a[0].localeCompare(b[0]))) {
      const local = new Map();
      for (const n of list) {
        const { syn, ini } = props.get(n), k = `${syn}|${normIni(ini)}`;
        let idx = local.get(k) ?? 0;
        let slot = `--gamut--${tag}${g}_${localSlug(syn, ini)}${idx}`;
        while (existing.has(slot) && !slots.has(slot)) { idx++; slot = `--gamut--${tag}${g}_${localSlug(syn, ini)}${idx}`; }
        local.set(k, idx + 1);
        rename.set(n, slot);
        registerSlot(slot, syn, ini);
      }
    }
  }

  const apply = (s) => (rename.size > 0 ? s.replace(/--[\w-]+/g, (m) => rename.get(m) ?? m) : s);
  if (!rename.size) return { chunks: chunks.slice(), propsCss: '', slots, rename, apply };
  const stripProps = (src) => pieces(src).map((p) => {
    if (p.kind !== 'rule') return p.text;
    const t = p.text.trimStart();
    if (t.startsWith('@property')) return rename.has(p.text.match(/@property\s+(--[\w-]+)/)?.[1]) ? '' : p.text;
    if (t.startsWith('@') && !t.startsWith('@keyframes') && !t.startsWith('@function')) {
      const o = p.text.indexOf('{'), c = p.text.lastIndexOf('}');
      if (o >= 0 && c > o) return p.text.slice(0, o + 1) + stripProps(p.text.slice(o + 1, c)) + p.text.slice(c);
    }
    return p.text;
  }).join('');
  const outChunks = chunks.map((chunk) => apply(stripProps(chunk)).replace(/\n{3,}/g, '\n\n'));
  const propsCss = [...slots.values()].join('\n');
  return { chunks: outChunks, propsCss, slots, rename, apply };
}

export function formatBundleBanner(name) {
  const { file, what, parts: list } = BUNDLES[name];
  const from = list.flatMap((p) => FROM[p] ?? []).filter((f, i, a) => a.findIndex((g) => g[0] === f[0] && g[1] === f[1]) === i);
  const spdx = ['MIT', ...new Set(from.map(([, , id]) => id).filter(Boolean))].join(' AND ');
  // The core has a usage guide. The thematic sheet inventories live in the README.
  const guide = name === 'core' ? `: ${what} (${list.join(', ')})` : '';
  const banner = (`/*! gamutant.css ${VERSION}, ${file}${guide}\n   SPDX-License-Identifier: ${spdx}\n`
    + [...new Set(from.filter(([h]) => h).map(([h]) => `   Copyright (c) ${h}\n`))].join('')
    + from.map(([, w]) => `   ${w}\n`).join('')
    + (from.length ? '   Their licences are in LICENSE-THIRD-PARTY.\n' : '')
    + (name === 'core' ? `\n   Add a part's class to an element and set its custom properties (README.md lists the parts):\n\n   <div class="gamut-fit-screen"\n        style="--gamut-in: oklch(0.75 0.4 60); background: var(--gamut-out)"></div>\n` : '')).trimEnd() + ' */';
  // Keep the 0.4.1 banners within each compressed budget without
  // changing the names or declarations shared by the linked sheets.
  if (name === 'spectral') return banner;
  if (name === 'contrast') return banner.replace(', ' + file, ' / contrast').replace(' */', '\n*/');
  const indent = name === 'analysis' ? '\n ' : '\n';
  return banner.replace('Their licences are in LICENSE-THIRD-PARTY.', 'See LICENSE-THIRD-PARTY.')
    .replaceAll('\n   ', indent);
}

// Compose gamutant-all.css verbatim from the 6 independently built bundles.
// Verifies every shared @property / @keyframes has 100% identical definition across all bundles.
export function composeAllFromBundles(bundleSheets, postcss, banner) {
  const layerOrder = [];
  const propsByName = new Map();
  const kfByName = new Map();
  const animNodes = [];
  const mainNodes = [];
  const slotLayers = new Map();
  const mediaPropsByKey = new Map();

  for (const [key, { file }] of Object.entries(BUNDLES)) {
    const css = bundleSheets[file] ?? bundleSheets[key];
    if (!css) throw new Error(`composeAllFromBundles: missing bundle ${file}`);
    const root = postcss.parse(css);
    root.each((n) => {
      if (n.type === 'comment') return;
      if (n.type === 'atrule' && n.name === 'layer' && !n.nodes) {
        if (!layerOrder.length) layerOrder.push(n.clone());
        return;
      }
      if (n.type === 'atrule' && n.name === 'property') {
        const nm = n.params.trim(), text = n.toString();
        const prev = propsByName.get(nm);
        if (prev && prev.text !== text) {
          throw new Error(`ABI conflict on @property ${nm} in ${file}: ${text} !== ${prev.text}`);
        }
        if (!prev) propsByName.set(nm, { text, node: n.clone() });
        return;
      }
      if (n.type === 'atrule' && n.name === 'media' && n.nodes?.length && n.nodes.every((c) => c.type === 'atrule' && c.name === 'property')) {
        const text = n.toString();
        if (!mediaPropsByKey.has(text)) mediaPropsByKey.set(text, n.clone());
        return;
      }
      if (n.type === 'atrule' && n.name === 'keyframes') {
        const nm = n.params.trim(), text = n.toString();
        const prev = kfByName.get(nm);
        if (prev && prev.text !== text) {
          throw new Error(`ABI conflict on @keyframes ${nm} in ${file}: ${text} !== ${prev.text}`);
        }
        if (!prev) kfByName.set(nm, { text, node: n.clone() });
        return;
      }
      if (n.type === 'atrule' && n.name === 'layer') {
        const ln = n.params.trim();
        if (ln === 'gamutant-anim') {
          for (const child of n.nodes ?? []) animNodes.push(child.clone());
        } else if (ln === 'gamutant') {
          for (const child of n.nodes ?? []) mainNodes.push(child.clone());
        } else {
          if (!slotLayers.has(ln)) slotLayers.set(ln, []);
          for (const child of n.nodes ?? []) slotLayers.get(ln).push(child.clone());
        }
        return;
      }
      throw new Error(`composeAllFromBundles: unexpected top-level node in ${file}: ${n.type} ${n.name ?? ''}`);
    });
  }

  const out = postcss.root();
  for (const lo of layerOrder) out.append(lo);
  for (const [ln, nodes] of slotLayers) {
    const blk = postcss.atRule({ name: 'layer', params: ln, raws: { before: '\n', between: '', after: '' } });
    for (const c of nodes) blk.append(c);
    out.append(blk);
  }
  // The prelude fixes precedence. Emit each whole layer, registrations
  // with their media overrides and keyframes in Brotli order.
  // Keep identical descriptors adjacent and numbered bank slots in numeric order.
  // Conditional registrations follow these defaults in their original order.
  const names = new Intl.Collator('en', { numeric: true });
  const propList = [...propsByName.values()].map(({ text, node }) => ({
    node, descriptors: text.slice(text.indexOf('{')),
  })).sort((a, b) => {
    if (a.descriptors < b.descriptors) return -1;
    if (a.descriptors > b.descriptors) return 1;
    return names.compare(a.node.params, b.node.params);
  }).map(({ node }) => node);
  for (const p of propList) { p.raws.before = '\n'; out.append(p); }
  for (const mp of mediaPropsByKey.values()) { mp.raws.before = '\n'; out.append(mp); }
  const kfList = [...kfByName.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([, x]) => x.node);
  for (const kf of kfList) { kf.raws.before = '\n'; out.append(kf); }
  if (animNodes.length) {
    const animBlk = postcss.atRule({ name: 'layer', params: 'gamutant-anim', raws: { before: '\n', between: '', after: '' } });
    for (const c of animNodes) animBlk.append(c);
    out.append(animBlk);
  }
  if (mainNodes.length) {
    const mainBlk = postcss.atRule({ name: 'layer', params: 'gamutant', raws: { before: '\n', between: '', after: '' } });
    for (const c of mainNodes) mainBlk.append(c);
    out.append(mainBlk);
  }
  // Keep directive boundaries visible and adjacent qualified rules compact.
  out.walk(n => {
    if (n.type === 'rule' && n.parent?.name !== 'keyframes') n.raws.before = '';
    if (n.type === 'atrule') {
      const compact = n.name === 'property' || (n.name === 'media' && n.prev()?.nodes);
      n.raws.before = compact ? '' : '\n';
    }
  });
  return `${banner}\n${out.toString().replace(/\n\s*\n/g, '\n').trim()}\n`;
}
