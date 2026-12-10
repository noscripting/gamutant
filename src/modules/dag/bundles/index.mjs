// Unified 58-Part Typed Color-Math DAG Bundle Registry (`modules/dag/bundles/index.mjs`).
//
// Single entry point compiling all 6 independent themed bundles (`core`, `spaces`, `mix`,
// `analysis`, `contrast`, `spectral`) and standalone Chrome `@function` bundle (`dist/fn.css`)
// from one typed DAG per part — zero duplicated `fn-wiring.mjs` copies.
// SPDX-License-Identifier: MIT

import { DagFnPool } from '../lower-fn.mjs';
import { CORE_PARTS, buildCoreDags, compileCoreBundle } from './core.mjs';
import { SPACES_PARTS, buildSpacesDags, compileSpacesBundle } from './spaces.mjs';
import { MIX_PARTS, buildMixDags, compileMixBundle } from './mix.mjs';
import { ANALYSIS_PARTS, buildAnalysisDags, compileAnalysisBundle } from './analysis.mjs';
import { CONTRAST_PARTS, buildContrastDags, compileContrastBundle } from './contrast.mjs';
import { SPECTRAL_PARTS, buildSpectralDags, compileSpectralBundle } from './spectral.mjs';

export const DAG_BUNDLES = Object.freeze({
  core: { parts: CORE_PARTS, buildDags: buildCoreDags, compile: compileCoreBundle },
  spaces: { parts: SPACES_PARTS, buildDags: buildSpacesDags, compile: compileSpacesBundle },
  mix: { parts: MIX_PARTS, buildDags: buildMixDags, compile: compileMixBundle },
  analysis: { parts: ANALYSIS_PARTS, buildDags: buildAnalysisDags, compile: compileAnalysisBundle },
  contrast: { parts: CONTRAST_PARTS, buildDags: buildContrastDags, compile: compileContrastBundle },
  spectral: { parts: SPECTRAL_PARTS, buildDags: buildSpectralDags, compile: compileSpectralBundle },
});

// Normalize any already-prefixed `.gamut-<cls>` selectors to canonical unprefixed `.<cls>`
// so all 6 bundles pass uniform bare selectors into `exclusiveGroupsFor`, `bankFixedAbi`, and `shipSheet`.
export function stripClassPrefix(css, prefix = 'gamut-') {
  const re = new RegExp(`(?<!\\d)\\.${prefix}([a-z][a-z0-9-]*)`, 'g');
  return css.replace(re, '.$1');
}

export function compileDagBundleByName(name, { pool = new DagFnPool('--gamut--d') } = {}) {
  const entry = DAG_BUNDLES[name];
  if (!entry) throw new Error(`modules/dag/bundles: unknown bundle "${name}"`);
  const res = entry.compile({ pool });
  return {
    ...res,
    classCss: stripClassPrefix(res.classCss),
  };
}

let _allDagsCache = null;
export function buildAllDagParts() {
  if (_allDagsCache) return _allDagsCache;
  const all = new Map();
  for (const entry of Object.values(DAG_BUNDLES)) {
    for (const [part, spec] of entry.buildDags()) all.set(part, spec);
  }
  _allDagsCache = all;
  return all;
}

/**
 * Compile the complete standalone `@function` sheet (`dist/fn.css`) directly from all 6
 * typed DAG bundles sharing one depth-indexed `DagFnPool`.
 */
export function compileAllDagFunctions({ FUNCTIONS = null } = {}) {
  const pool = new DagFnPool('--gamut--d');
  const byPart = new Map();
  const extraFns = [];

  for (const name of Object.keys(DAG_BUNDLES)) {
    const res = DAG_BUNDLES[name].compile({ pool });
    for (const [k, css] of res.fnByPart) {
      byPart.set(k, css);
    }
    if (res.extraFns) extraFns.push(...res.extraFns);
  }

  const ordered = [];
  const emitted = new Set();
  if (FUNCTIONS) {
    for (const f of FUNCTIONS) {
      const css = byPart.get(f.cls);
      if (css) { ordered.push(css); emitted.add(f.cls); }
    }
  }
  for (const [k, css] of byPart) {
    if (!emitted.has(k)) ordered.push(css);
  }
  for (const css of extraFns) ordered.push(css);
  const poolCss = pool.emit();
  const rawJoined = [poolCss, ...ordered].filter(Boolean).join('\n');
  // Deduplicate @function blocks by exact function name (supports single-line & multi-line @function rules).
  const seenFnNames = new Set();
  const blocks = [];
  let i = 0;
  while (i < rawJoined.length) {
    const idx = rawJoined.indexOf('@function ', i);
    if (idx < 0) { blocks.push(rawJoined.slice(i)); break; }
    if (idx > i) blocks.push(rawJoined.slice(i, idx));
    const open = rawJoined.indexOf('{', idx);
    if (open < 0) { blocks.push(rawJoined.slice(idx)); break; }
    let depth = 1, j = open + 1;
    while (j < rawJoined.length && depth > 0) {
      if (rawJoined[j] === '{') depth++;
      else if (rawJoined[j] === '}') depth--;
      j++;
    }
    const block = rawJoined.slice(idx, j);
    const fnName = /^@function\s+(--[\w-]+)/.exec(block)?.[1];
    if (!fnName || !seenFnNames.has(fnName)) {
      if (fnName) seenFnNames.add(fnName);
      blocks.push(block);
    }
    i = j;
  }
  const deduped = blocks.join('').replace(/\n{3,}/g, '\n\n').trim() + '\n';
  return {
    fnCss: deduped,
    byPart,
    poolCss,
    count: seenFnNames.size,
  };
}
