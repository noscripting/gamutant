// Pure Node ESM stylesheet compiler: compiles draft CSS color functions and --gamut-*() calls to 3-engine CSS
// with zero @function, and optionally tree-shakes a gamutant bundle against HTML markup.
import { compile as compileSyntax } from '../syntax.mjs';
import { trim as trimSheet } from '../lib/css-trim.mjs';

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

export function compileSheet(css, { html = '', bundleCss = '', from, all = false, other = '', staticFold = true, trim = true } = {}) {
  const syntax = compileSyntax(css, { from, all, staticFold });
  let trimmed = null;
  let out = syntax.css;
  if (bundleCss) {
    const combinedOther = [syntax.css, other].filter(Boolean).join('\n');
    // Keep @function definitions only if uncompiled/refused or external CSS still invokes a --gamut-*() function.
    const needsFn = /--gamut-[\w-]+\(/.test(combinedOther);
    const sourceBundle = needsFn ? bundleCss : stripFunctionAtRules(bundleCss);
    if (html && trim) {
      trimmed = trimSheet(sourceBundle, html, { other: combinedOther });
      const cleanTrim = trimmed.css ? (needsFn ? trimmed.css : stripFunctionAtRules(trimmed.css)) : '';
      out = cleanTrim ? `${cleanTrim}\n${syntax.css}` : syntax.css;
    } else {
      out = sourceBundle ? `${sourceBundle}\n${syntax.css}` : syntax.css;
    }
  }
  return {
    css: out,
    syntax,
    trimmed,
    bytes: { in: css.length + (bundleCss?.length ?? 0), out: out.length },
  };
}

export { trimSheet };
