// Zero-dependency PostCSS 8 plugin for gamutant.css: statically constant-folds literal CSS Color 4/5/6 and
// --gamut-*() calls to zero-runtime CSS colors and compiles dynamic var()/currentColor/screen calls onto
// 3-engine pure CSS custom properties (with zero @function).
// SPDX-License-Identifier: MIT
import { compile } from '../syntax.mjs';

const MAYBE_CALL = /(?:--gamut-[a-z0-9-]+|contrast-color|color-mix|device-cmyk|color-hdr|hdr-color)\s*\(/i;

export function gamutantPostcss(options = {}) {
  const { staticFold = true, all = false, onRefused = null } = options;
  return {
    postcssPlugin: 'gamutant-css',
    Once(root, helpers = {}) {
      const { result, postcss } = helpers;
      const raw = root.toString();
      if (!MAYBE_CALL.test(raw)) return;
      const from = result?.opts?.from ?? root.source?.input?.file;
      const res = compile(raw, { from, all, staticFold });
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
        });
      }
      if (res.calls === 0 && res.css === raw) return;
      const parse = helpers.parse ?? postcss?.parse;
      if (typeof parse !== 'function') {
        throw new Error('gamutantPostcss: PostCSS 8 Once(root, { postcss }) parser helper is required');
      }
      const next = parse(res.css, { from });
      root.removeAll();
      root.append(...next.nodes);
    },
  };
}

gamutantPostcss.postcss = true;
export default gamutantPostcss;
