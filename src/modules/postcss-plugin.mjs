// Zero-dependency PostCSS 8 plugin for gamutant.css: statically constant-folds literal CSS Color 4/5/6 and
// --gamut-*() calls to zero-runtime CSS colors and compiles dynamic var()/currentColor/screen calls onto
// 3-engine pure CSS custom properties (with zero @function).
// SPDX-License-Identifier: MIT
import { compile, hasCompilerCall } from '../syntax.mjs';

export function gamutantPostcss(options = {}) {
  const { staticFold = true, all = false, onRefused = null } = options;
  return {
    postcssPlugin: 'gamutant-css',
    Once(root, helpers = {}) {
      const { result, postcss } = helpers;
      const raw = root.toString();
      if (!hasCompilerCall(raw)) return;
      const from = result?.opts?.from ?? root.source?.input?.file;
      const res = compile(raw, { from, all, staticFold, contrastPaths: options.contrastPaths, branchPaths: options.branchPaths, guardPaths: options.guardPaths, paths: options.paths });
      if (res.refused.length) {
        if (typeof onRefused === 'function') {
          onRefused(res.refused, result);
        } else if (result?.warn) {
          for (const msg of res.refused) result.warn(msg);
        }
      }
      if (result?.messages) {
        result.messages.push({
          type: 'gamutant-stats',
          plugin: 'gamutant-css',
          calls: res.calls,
          folded: res.folded,
          hoisted: res.hoisted,
          deduped: res.deduped,
          refused: res.refused,
          bytes: res.bytes,
          ...(res.paths && { paths: res.paths }),
        });
      }
      if (res.calls === 0 && res.css === raw) return;
      const parse = helpers.parse ?? postcss?.parse;
      if (typeof parse !== 'function') {
        throw new Error('gamutantPostcss: PostCSS 8 Once(root, { postcss }) parser helper is required');
      }
      const next = parse(res.css, { from });
      root.removeAll();
      // Append the parsed root as a unit so moving its first node does not
      // reset the second node's leading whitespace.
      root.append(next);
    },
  };
}

gamutantPostcss.postcss = true;
export default gamutantPostcss;
