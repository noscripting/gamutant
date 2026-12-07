
// Keeps invocations prefix-matchable (no cd &&, no VAR=val env prefixes) and prevents relative
// arguments from silently resolving against the root checkout instead of the script's worktree.
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const repoRootFrom = (metaUrl, up = '..') => resolve(dirname(fileURLToPath(metaUrl)), up);

// Resolve a CLI path argument against toolRoot when cwd is outside toolRoot (unless cwd+arg is already inside toolRoot).
export function resolveWorktreePath(p, toolRoot) {
  if (!p || p.startsWith('/') || /^[A-Za-z]:[\\/]/.test(p)) return p;
  const root = resolve(toolRoot);
  const cwd = process.cwd();
  const fromCwd = resolve(cwd, p);
  const fromRoot = resolve(root, p);

  if (cwd === root || cwd.startsWith(root + '/') || fromCwd === root || fromCwd.startsWith(root + '/')) return existsSync(fromCwd) || !existsSync(fromRoot) ? fromCwd : fromRoot;
  return existsSync(fromRoot) || !existsSync(fromCwd) ? fromRoot : fromCwd;
}

// Parse common global flags (--engines, --isolated, --seed) without mutating argv.
export function cliEngineFlags(argv = process.argv.slice(2)) {
  let engines = null, isolated = false, seed = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--isolated') isolated = true;
    else if (a.startsWith('--engines=')) engines = a.slice('--engines='.length);
    else if (a === '--engines' && i + 1 < argv.length && !argv[i + 1].startsWith('--')) engines = argv[++i];
    else if (a.startsWith('--seed=')) seed = a.slice('--seed='.length);
    else if (a === '--seed' && i + 1 < argv.length && !argv[i + 1].startsWith('--')) seed = argv[++i];
  }
  return { engines, isolated, seed };
}

// Extract --flag=val / --flag val / boolean --flag from argv, returning { flags, rest }.
export function parseCli(argv = process.argv.slice(2), { valueFlags = [], boolFlags = [] } = {}) {
  const vals = new Set(valueFlags), bools = new Set(boolFlags);
  const flags = {}, rest = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') { rest.push(...argv.slice(i)); break; }
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq !== -1) {
        const k = a.slice(2, eq);
        if (vals.has(k)) { flags[k] = a.slice(eq + 1); continue; }
      } else {
        const k = a.slice(2);
        if (bools.has(k)) { flags[k] = true; continue; }
        const next = argv[i + 1];
        const nextIsFlag = next === '--' || (next?.startsWith('--') && (bools.has(next.slice(2)) || vals.has(next.slice(2).split('=')[0])));
        if (vals.has(k) && i + 1 < argv.length && !nextIsFlag) { flags[k] = argv[++i]; continue; }
      }
    }
    rest.push(a);
  }
  return { flags, rest };
}

// Read an option from CLI flags first, then process.env[envKey], then fallback.
export const optOf = (flags, flagKey, envKey, fallback = undefined) =>
  flags[flagKey] !== undefined ? flags[flagKey]
    : (envKey && process.env[envKey] !== undefined && process.env[envKey] !== '' ? process.env[envKey] : fallback);
