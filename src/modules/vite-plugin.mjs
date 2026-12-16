// Zero-dependency Vite plugin for gamutant.css: statically constant-folds literal CSS Color 4/5/6 and
// --gamut-*() calls to zero-runtime CSS colors at build time, compiles dynamic var()/currentColor/screen
// calls onto 3-engine pure CSS (with zero @function), and optionally bundles/tree-shakes gamutant CSS.
// SPDX-License-Identifier: MIT
import { compileSheet } from './sheet-compiler.mjs';
import { hasCompilerCall } from '../syntax.mjs';

function matchFilter(filter, id) {
  if (!filter) return false;
  if (typeof filter === 'function') return Boolean(filter(id));
  if (filter instanceof RegExp) return filter.test(id);
  if (typeof filter === 'string') return id.includes(filter);
  if (Array.isArray(filter)) return filter.some((f) => matchFilter(f, id));
  return false;
}

export function gamutantVite(options = {}) {
  const {
    staticFold = true,
    bundleCss = '',
    html = '',
    trim = true,
    prefix = '',
    all = false,
    include = /\.css(?:$|\?)/i,
    exclude = /node_modules/,
  } = options;

  const stats = {
    files: 0,
    calls: 0,
    folded: 0,
    hoisted: 0,
    deduped: 0,
    bytesIn: 0,
    bytesOut: 0,
    refused: [],
    ...(options.paths && { paths: [] }),
  };

  const resetStats = () => {
    stats.files = 0;
    stats.calls = 0;
    stats.folded = 0;
    stats.hoisted = 0;
    stats.deduped = 0;
    stats.bytesIn = 0;
    stats.bytesOut = 0;
    stats.refused = [];
    if (stats.paths) stats.paths.length = 0;
  };

  return {
    name: 'gamutant-css',
    enforce: 'pre',
    stats,
    buildStart() {
      resetStats();
    },
    transform(code, id) {
      if (typeof code !== 'string' || !id) return null;
      if (!matchFilter(include, id) || matchFilter(exclude, id)) return null;
      const hasCalls = hasCompilerCall(code);
      if (!hasCalls && !bundleCss) return null;
      const res = compileSheet(code, {
        from: id,
        staticFold,
        contrastPaths: options.contrastPaths, branchPaths: options.branchPaths, guardPaths: options.guardPaths, paths: options.paths,
        bundleCss, prefix, specialize: options.specialize,
        html,
        trim,
        all,
      });
      stats.files++;
      stats.calls += res.syntax.calls;
      stats.folded += res.syntax.folded;
      if (res.syntax.paths) stats.paths.push(...res.syntax.paths);
      stats.hoisted += res.syntax.hoisted;
      stats.deduped += res.syntax.deduped;
      stats.bytesIn += res.bytes.in;
      stats.bytesOut += res.bytes.out;
      if (res.syntax.refused.length) stats.refused.push(...res.syntax.refused);
      if (res.syntax.calls === 0 && !bundleCss && res.css === code) return null;
      return { code: res.css, map: null };
    },
  };
}

export default gamutantVite;
