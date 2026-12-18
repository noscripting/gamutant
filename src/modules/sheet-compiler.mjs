// Pure Node ESM stylesheet compiler covering all 58 gamutant parts:
//   - All 47 function parts (--gamut-*(), including fit-screen and fit-gradient) + 5 CSS Color 5/6/HDR drafts
//     compile via compileSyntax(): literal calls static-fold to 0 B runtime CSS (0 @property), and dynamic
//     var() / currentColor / screen-target calls lower to suffixed, deduplicated 3-engine CSS with zero @function.
//   - All 11 class-only parts (pipe, check, system, palette-solve, light-dark, dark-adapt, color-extract,
//     theme-solve, daltonize, crisp, ramp) and any direct .gamut-* class usage across all 58 parts are tree-shaken
//     cleanly from bundleCss against HTML markup via trimSheet() with all @function blocks stripped.
import { REGISTRY } from '../registry.mjs';
import { bindBundle, compile as compileSyntax, hasGamutFnCall } from '../syntax.mjs';
import { trim as trimSheet } from '../lib/css-trim.mjs';

const CUSTOM_FN_PARTS = new Set(['fit-screen', 'fit-gradient']);
export const FUNCTION_PARTS = Object.freeze(
  REGISTRY.filter((r) => r.fn || CUSTOM_FN_PARTS.has(r.part)).map((r) => r.part),
);
export const CLASS_PARTS = Object.freeze(
  REGISTRY.filter((r) => !r.fn && !CUSTOM_FN_PARTS.has(r.part)).map((r) => r.part),
);

// Strip leading license banners (optional) and top-level @function blocks safely, skipping comments and strings.
export function stripFunctionAtRules(css, { stripLeadingComments = false } = {}) {
  const s = stripLeadingComments ? css.replace(/^\s*(?:\/\*[\s\S]*?\*\/\s*)+/, '') : css;
  let out = '', i = 0;
  const n = s.length;
  const skipQuoted = (q) => {
    let j = i + 1;
    while (j < n && s[j] !== q) { if (s[j] === '\\') j++; j++; }
    return j < n ? j + 1 : n;
  };
  while (i < n) {
    if (s[i] === '/' && s[i + 1] === '*') {
      const end = s.indexOf('*/', i + 2);
      const next = end < 0 ? n : end + 2;
      out += s.slice(i, next);
      i = next;
      continue;
    }
    if (s[i] === '"' || s[i] === "'") {
      const next = skipQuoted(s[i]);
      out += s.slice(i, next);
      i = next;
      continue;
    }
    if (s[i] === '@' && /^@function(?![\w-])/i.test(s.slice(i, i + 10))) {
      let pd = 0;
      while (i < n && (pd > 0 || (s[i] !== '{' && s[i] !== ';'))) {
        if (s[i] === '"' || s[i] === "'") { i = skipQuoted(s[i]); continue; }
        if (s[i] === '/' && s[i + 1] === '*') { const end = s.indexOf('*/', i + 2); i = end < 0 ? n : end + 2; continue; }
        if (s[i] === '(') pd++;
        else if (s[i] === ')' && pd > 0) pd--;
        i++;
      }
      if (i < n && s[i] === '{') {
        let d = 0;
        while (i < n) {
          if (s[i] === '"' || s[i] === "'") { i = skipQuoted(s[i]); continue; }
          if (s[i] === '/' && s[i + 1] === '*') { const end = s.indexOf('*/', i + 2); i = end < 0 ? n : end + 2; continue; }
          if (s[i] === '{') d++;
          else if (s[i] === '}' && !--d) { i++; break; }
          i++;
        }
      } else if (i < n) i++;
      continue;
    }
    out += s[i++];
  }
  return out.replace(/\n{2,}/g, '\n').trim();
}

function decodeHtmlEntities(s) {
  return s.replace(/&(?:#x([0-9a-f]+)|#([0-9]+)|(quot|apos|amp|lt|gt));?/gi, (_, hex, dec, named) => {
    if (hex) { const cp = parseInt(hex, 16); return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : ''; }
    if (dec) { const cp = parseInt(dec, 10); return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : ''; }
    return { quot: '"', apos: "'", amp: '&', lt: '<', gt: '>' }[named.toLowerCase()] ?? '';
  });
}

function extractHtmlCssSources(html) {
  if (!html) return '';
  const chunks = [];
  for (const m of html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)) chunks.push(m[1]);
  // Match real style attributes only (word boundary excluding data-style / my-style), quoted or unquoted, with HTML entity decoding.
  for (const m of html.matchAll(/(?<![\w-])style\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi)) {
    const raw = m[1] ?? m[2] ?? m[3] ?? '';
    if (raw) chunks.push(decodeHtmlEntities(raw));
  }
  return chunks.join('\n');
}

function pruneEmptyRules(css) {
  let prev = css;
  while (true) {
    const next = prev
      .replace(/(?<![\w.-]):root\{\s*\}/g, '')
      .replace(/@(?:supports|container|layer|media)[^{;]*\{\s*\}/g, '')
      .replace(/\n{2,}/g, '\n')
      .trim();
    if (next === prev) return next;
    prev = next;
  }
}

export function compileSheet(css, { html = '', bundleCss = '', from, all = false, other = '', staticFold = true, paths, branchPaths, contrastPaths, guardPaths, trim = true, specialize, prefix } = {}) {
  const syntax = compileSyntax(css, { from, all, staticFold, paths, branchPaths, contrastPaths, guardPaths });
  const bytesIn = css.length + (bundleCss?.length ?? 0);
  if (specialize) bundleCss = bindBundle(bundleCss, specialize, staticFold ? paths : undefined);
  if (prefix && bundleCss) bundleCss = bundleCss.replace(/\.gamut-/g, `.${prefix}`);
  let trimmed = null;
  let out = syntax.css;
  if (bundleCss) {
    const combinedOther = [syntax.css, other].filter(Boolean).join('\n');
    const htmlCss = extractHtmlCssSources(html);
    // Keep @function definitions only if executable CSS (compiled, external, or HTML inline/<style>) actually invokes --gamut-*().
    const needsFn = hasGamutFnCall(combinedOther) || hasGamutFnCall(htmlCss);
    const sourceBundle = needsFn ? bundleCss : stripFunctionAtRules(bundleCss);
    if (html && trim) {
      const trimOther = [combinedOther, htmlCss].filter(Boolean).join('\n');
      trimmed = trimSheet(sourceBundle, html, { other: trimOther });
      const rawTrim = trimmed.css ? (needsFn ? trimmed.css : stripFunctionAtRules(trimmed.css)) : '';
      const cleanTrim = rawTrim ? pruneEmptyRules(rawTrim) : '';
      out = cleanTrim ? `${cleanTrim}\n${syntax.css}` : syntax.css;
    } else {
      out = sourceBundle ? `${sourceBundle}\n${syntax.css}` : syntax.css;
    }
  }
  return {
    css: out,
    syntax,
    trimmed,
    bytes: { in: bytesIn, out: out.length },
  };
}

export { trimSheet };
