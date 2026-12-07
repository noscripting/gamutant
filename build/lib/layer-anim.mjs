// A PostCSS plugin: moves every `animation*` / `transition*` declaration marked !important (outside @keyframes) into
// `@layer <name> { <same selector> { ... } }` right after its rule. With `@layer <name>;` declared first in the sheet,
// CSS Cascade 5's reversed layer order for !important makes these beat both unlayered `!important` resets and later
// layered ones (`@layer reset { * { animation: none !important } }`), in Chrome, WebKit and Firefox
// (CSS Cascade 5).
const ANIM_PROP = /^(?:animation|transition)(?:-|$)/i;
export const layerImportantAnim = (layerName) => ({
  postcssPlugin: 'store-layer-important-anim',
  OnceExit(root, { Rule, AtRule }) {
    const skip = (n) => n.type === 'atrule' && (/keyframes$/i.test(n.name) || /^layer$/i.test(n.name));
    const inRule = (n) => { for (let p = n.parent; p && p.type !== 'root'; p = p.parent) { if (skip(p)) return false; if (p.type === 'rule') return true; } return false; };
    const found = [];
    // a rule's declarations, and those straight inside an at-rule nested in a rule (`.x { @supports (...) { ... } }`)
    root.walk((box) => {
      if (box.type !== 'rule' && !(box.type === 'atrule' && box.nodes && !skip(box) && inRule(box))) return;
      for (let p = box.parent; p && p.type !== 'root'; p = p.parent) if (skip(p)) return;
      const moved = [];
      // a comment on a line of its own goes with the moved declaration after it; one trailing a line (no newline before
      // it) goes where the node before it went
      let notes = [], last = false;
      box.each((node) => {
        if (node.type === 'comment') {
          if (!/\n/.test(node.raws.before ?? '\n')) { if (last) moved.push(node); }
          else notes.push(node);
        } else if (node.type === 'decl' && node.important && ANIM_PROP.test(node.prop)) { moved.push(...notes, node); notes = []; last = true; }
        else { notes = []; last = false; }
      });
      if (moved.length) found.push({ box, moved });
    });
    for (const { box, moved } of found) {
      const clone = new Rule({ selector: box.type === 'rule' ? box.selector : '&', raws: { between: ' ', semicolon: true, after: box.raws.after ?? '\n' } });
      for (const decl of moved) { decl.remove(); clone.append(decl); }
      const layer = new AtRule({ name: 'layer', params: layerName, raws: { afterName: ' ', between: ' ', after: ' ' } });
      layer.append(clone);
      if (box.type === 'rule') { box.after(layer); if (!box.nodes.length) box.remove(); }
      else box.append(layer);
    }
  },
});
export const STORE_ANIM_LAYER = 'store-anim';
// The board's layers, declared first in every build: store-anim holds the !important animations and transitions
// (first, so it wins among !important), store-base the resets that an author's rule must still beat in any layer.
export const STORE_LAYERS = `@layer ${STORE_ANIM_LAYER}, store-base;`;

// layerSheet(text, layer): the same move on a whole sheet's text, for a library's own build (ctx sheet.mjs, newt and
// nudge build.mjs, noscripting.mjs build): returns { out, moved, left }, `@layer <layer>;` declared before the first
// rule (after @charset and the header comment) when anything moved; `left` counts what is still outside a layer.
const countLoose = (root) => {
  let n = 0;
  root.walkDecls((d) => {
    if (!d.important || !ANIM_PROP.test(d.prop)) return;
    for (let p = d.parent; p && p.type !== 'root'; p = p.parent) if (p.type === 'atrule' && /^(layer|.*keyframes)$/i.test(p.name)) return;
    n++;
  });
  return n;
};
let postcssLib;
const loadPostcss = async () => {
  if (postcssLib) return postcssLib;
  const { createRequire } = await import('node:module');
  postcssLib = createRequire(import.meta.url)('postcss');
  return postcssLib;
};
export async function layerSheet(text, layer, from = 'sheet.css') {
  const postcss = await loadPostcss(), root = postcss.parse(text, { from }), moved = countLoose(root);
  if (!moved) return { out: text, moved: 0, left: 0 };
  const res = await postcss([layerImportantAnim(layer)]).process(root, { from });
  if (!res.root.nodes.some((x) => x.type === 'atrule' && x.name === 'layer' && !x.nodes && x.params.split(',').map((p) => p.trim()).includes(layer))) {
    const first = res.root.nodes.find((x) => x.type !== 'comment' && !(x.type === 'atrule' && x.name === 'charset'));
    const at = postcss.atRule({ name: 'layer', params: layer });
    if (first) first.before(at); else res.root.append(at);
    at.raws.before = first ? '\n' : ''; at.raws.after = '';
  }
  return { out: res.root.toString(), moved, left: countLoose(res.root) };
}

const SKIP_AT_SYNC = /^@(?:keyframes|-webkit-keyframes|layer|property|font-face|counter-style)\b/i;
function splitCssItemsSync(body) {
  const items = [];
  let i = 0;
  const n = body.length;
  while (i < n) {
    while (i < n && /\s/.test(body[i])) i++;
    if (i >= n) break;
    if (body[i] === '/' && body[i + 1] === '*') {
      const end = body.indexOf('*/', i + 2);
      i = end < 0 ? n : end + 2;
      continue;
    }
    let j = i, quote = null, pDepth = 0;
    while (j < n) {
      const ch = body[j];
      if (quote) {
        if (ch === '\\') j++;
        else if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '/' && body[j + 1] === '*') {
        const end = body.indexOf('*/', j + 2);
        j = end < 0 ? n : end + 1;
      } else if (ch === '(') {
        pDepth++;
      } else if (ch === ')') {
        pDepth = Math.max(0, pDepth - 1);
      } else if (pDepth === 0 && (ch === '{' || ch === ';')) {
        break;
      }
      j++;
    }
    if (j >= n || body[j] === ';') {
      const raw = body.slice(i, j).trim();
      if (raw) items.push({ kind: 'stmt', text: raw });
      i = j + 1;
      continue;
    }
    const prelude = body.slice(i, j).trim();
    let k = j + 1, bDepth = 1;
    quote = null;
    while (k < n && bDepth > 0) {
      const ch = body[k];
      if (quote) {
        if (ch === '\\') k++;
        else if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '/' && body[k + 1] === '*') {
        const end = body.indexOf('*/', k + 2);
        k = end < 0 ? n : end + 1;
      } else if (ch === '{') {
        bDepth++;
      } else if (ch === '}') {
        bDepth--;
      }
      k++;
    }
    items.push({ kind: 'block', prelude, inner: body.slice(j + 1, k - 1) });
    i = k;
  }
  return items;
}

// Zero-dependency synchronous BOARD.md rule 11 shield: hoists all engine animation*/transition* rules (preserving
// exact source order, specificity, and enclosing @container/@supports/@media wrappers) into a first-declared
// `@layer <layer>` with `!important`, plus optional extra firewall rules (BOARD.md rule 9).
export function shieldAnimSheet(css, layer, { baseLayer = null, extraRules = [] } = {}) {
  const shielded = [];
  const wrapAt = (atStack, ruleText) => {
    let s = ruleText;
    for (let i = atStack.length - 1; i >= 0; i--) s = `${atStack[i]}{${s}}`;
    return s;
  };
  const walk = (body, atStack, selStack) => {
    const out = [];
    const items = splitCssItemsSync(body);
    const keptDecls = [];
    const animDecls = [];
    const flushDecls = () => {
      if (animDecls.length) {
        const sel = selStack.join(' ');
        shielded.push(wrapAt(atStack, `${sel}{${animDecls.join(';')}}`));
        animDecls.length = 0;
      }
      if (keptDecls.length) {
        out.push(keptDecls.join(';'));
        keptDecls.length = 0;
      }
    };
    for (const it of items) {
      if (it.kind === 'stmt') {
        if (selStack.length === 0) { out.push(`${it.text};`); continue; }
        const colon = it.text.indexOf(':');
        if (colon < 0) { keptDecls.push(it.text); continue; }
        const prop = it.text.slice(0, colon).trim();
        const val = it.text.slice(colon + 1).trim();
        if (ANIM_PROP.test(prop)) {
          const cleanVal = val.replace(/\s*!important\s*$/i, '').trim();
          animDecls.push(`${prop}:${cleanVal}!important`);
        } else {
          keptDecls.push(`${prop}:${val}`);
        }
        continue;
      }
      flushDecls();
      if (it.prelude.startsWith('@')) {
        if (SKIP_AT_SYNC.test(it.prelude)) {
          out.push(`${it.prelude}{${it.inner}}`);
        } else {
          const innerOut = walk(it.inner, [...atStack, it.prelude], selStack);
          if (innerOut) out.push(`${it.prelude}{${innerOut}}`);
        }
      } else {
        const innerOut = walk(it.inner, atStack, [...selStack, it.prelude]);
        if (innerOut) out.push(`${it.prelude}{${innerOut}}`);
      }
    }
    flushDecls();
    let res = '';
    for (let idx = 0; idx < out.length; idx++) {
      if (idx > 0 && !out[idx - 1].endsWith('}') && !out[idx - 1].endsWith(';')) res += ';';
      res += out[idx];
    }
    return res;
  };
  const rest = walk(css, [], []);
  for (const r of extraRules) shielded.push(r);
  const decl = baseLayer ? `@layer ${layer},${baseLayer};` : `@layer ${layer};`;
  return `${decl}${rest}@layer ${layer}{${shielded.join('')}}`;
}

// node build/lib/layer-anim.mjs <layer> <sheet.css>... [--check]: rewrite each hand-written sheet in place, its !important
// animations and transitions moved into @layer <layer> and `@layer <layer>;` declared before its first rule (after
// @charset and the header comment). --check rewrites nothing and exits 1 when a sheet still has one to move.
if (import.meta.main) {
  const { readFileSync, writeFileSync } = await import('node:fs');
  const args = process.argv.slice(2), check = args.includes('--check'), [layer, ...files] = args.filter((a) => a !== '--check');
  if (!layer || !files.length || !/^[a-z][a-z0-9-]*$/.test(layer)) { console.error('usage: node build/lib/layer-anim.mjs <layer> <sheet.css>... [--check]'); process.exit(2); }
  let left = 0;
  for (const file of files) {
    const text = readFileSync(file, 'utf8');
    if (check) { const n = countLoose((await loadPostcss()).parse(text, { from: file })); if (n) { left += n; console.log(`${file}: ${n} !important animation/transition declarations outside @layer`); } continue; }
    const r = await layerSheet(text, layer, file);
    left += r.left;
    if (r.out !== text) { writeFileSync(file, r.out); console.log(`${file}: ${r.moved} moved into @layer ${layer}`); }
    else console.log(`${file}: nothing to move`);
  }
  process.exit(left ? 1 : 0);
}
