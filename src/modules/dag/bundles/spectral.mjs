// Typed Color-Math DAG Bundle for `spectral` (`spectral-31` + `soft-proof`).
//
// Single-source-of-truth DAG definitions lowered mechanically to all 3 targets:
//   1. Pure-CSS class bundle (`lowerClass`) — zero @function, zero @font-face, zero var(--typed-color, 0)
//   2. Native Chrome `@function` bundle (`lowerFn`) — depth-indexed helpers, zero Blink hash-order cycles
//   3. Pure-JS static-fold evaluator (`evalDag`) — matches 31-band & soft-proof JS oracles <= 1e-3
//
// Preserves every 0.1.5 mathematical optimization:
//   - Guarded Planckian blackbody denominators `max(1e-9, ...)` (0 unproven div/log/sqrt/pow)
//   - Shared illuminant & 11-bank Bradford-fused CIE 1931 quadrature DAG combinators
//   - Block-sparse exact-D65 31-band RGB basis + 4-bank sparse metameric null-space modes
//   - Exact 31-band Kubelka-Munk mixing (.spectral-km), Kubelka 1948 two-flux glazing (.spectral-glaze),
//     Airy/Fresnel s+p thin-film interference (.spectral-thin-film), Stokes-shift UV/violet fluorescence
//     (.spectral-fluoresce), camera-unadapted mode (.spectral-camera), and 7 artist pigments + olive pair
//   - Rationalized `tTv` inverse dot-gain (0 catastrophic cancellation near 0), native-Lab 2-block
//     active-set secant Gauss-Newton with fused CIEDE2000 tensor `Q = W^T W`, multi-substrate press
//     profiles (fogra39, uncoated, newsprint), OOG alarm/heatmap/plates, and 5th-ink ECG separation
// SPDX-License-Identifier: MIT

import zlib from 'node:zlib';
import { Dag, SPACE_CHANNELS } from '../ir.mjs';
import { sharedBankSlots } from '../../bundle-abi.mjs';
import { scheduleDag } from '../schedule.mjs';
import { lowerClass, emitColorOrAny } from '../lower-class.mjs';
import { lowerFn, DagFnPool } from '../lower-fn.mjs';
import { FIREFOX_SUPPORTS, IF_SUPPORTS, NOT_IF_SUPPORTS } from '../../common.mjs';
import {
  SPECTRAL_31_WL,
  SPECTRAL_31_CMF,
  SPECTRAL_31_ILLUMINANT_IDS,
  SPECTRAL_31_ILLUMINANTS,
  SPECTRAL_31_UV,
  SPECTRAL_31_BASIS,
  SPECTRAL_31_TRANS_IDX,
  SPECTRAL_31_METAMERS,
  SPECTRAL_31_PIGMENTS,
  resolveIlluminantSpd31Js,
} from '../../spectral-31.mjs';
import { PRESS_PROFILES, ECG_INKS } from '../../soft-proof-eval.mjs';

export const SPECTRAL_PARTS = Object.freeze(['spectral-31', 'soft-proof']);

// Replace every `color(from var(<ku>) srgb-linear ...)` call (whether top-level or inside `if(...)`)
// with direct reads of `--gamut--kel-r` (`u`) and `--gamut--kel-g` (`exp(-u)`).
function replacePlanckCalls(val, prefix, u, attenuation) {
  let out = '', i = 0;
  while (i < val.length) {
    const idx = val.indexOf(prefix, i);
    if (idx < 0) { out += val.slice(i); break; }
    out += val.slice(i, idx) + 'color(srgb-linear ';
    let j = idx + prefix.length, depth = 1;
    while (j < val.length && depth > 0) {
      if (val[j] === '(') depth++;
      else if (val[j] === ')') depth--;
      j++;
    }
    const inner = val.slice(idx + prefix.length, j);
    out += inner.replace(/\b[rg]\b/g, c => 'var(' + (c === 'r' ? u : attenuation) + ')');
    i = j;
  }
  return out;
}

// The Planck spectrum reuses u and exp(-u) across 31 wavelengths
// plus ultraviolet. Neither number needs a trip through a color.
// Split the carrier after linking, when both the illuminant modifier
// and container query have their final register names.
// Emit `--gamut--kr` / `--gamut--kg` ONLY on Kelvin rules (never eagerly on base `.spectral-31`).
function registerPlanck(root, layer) {
  const u = '--gamut--kr', attenuation = '--gamut--kg';
  let packed;
  root.walkDecls(d => {
    if (d.value.startsWith('color(srgb-linear calc(25693/clamp(1500,var(--gamut-kelvin,')) packed = d;
  });
  if (!packed) throw Error('Missing shared Planck spectrum');
  const prefix = 'color(from var(' + packed.prop + ') srgb-linear ';
  const banks = [];
  root.walkDecls(d => {
    if (!d.value.includes(prefix)) return;
    if (d.parent?.selector?.includes('soft-proof') || d.parent?.selector?.includes('cmyk-')) return;
    banks.push(d);
  });
  if (banks.length < 3) throw Error('Expected shared Planck channels');
  const match = packed.value.match(/^color\(srgb-linear (calc\(.+\)) exp\(-(.+)\) 0\)$/);
  if (!match || match[1] !== 'calc(' + match[2] + ')') throw Error('Unexpected Planck carrier');
  const uExpr = match[1];
  const attExpr = 'exp(-1*var(' + u + '))';
  const kelvinParents = new Set();
  const ifParents = new Set();
  for (const bank of banks) {
    const rule = bank.parent;
    const at = rule.parent;
    const isContainerKelvin = at?.type === 'atrule' && at.name === 'container' && at.params.includes('kelvin');
    const isClassKelvin = rule.selector === '.gamut-illuminant-kelvin';
    const isIfBlock = at?.type === 'atrule' && at.name === 'supports' && !at.params.includes('not ') && at.params.includes('if(');
    if (isContainerKelvin || isClassKelvin) kelvinParents.add(rule);
    else if (isIfBlock) ifParents.add(rule);
  }
  for (const parent of kelvinParents) {
    parent.prepend({ prop: attenuation, value: attExpr });
    parent.prepend({ prop: u, value: uExpr });
  }
  for (const parent of ifParents) {
    parent.prepend({ prop: attenuation, value: 'if(style(--gamut-illuminant:kelvin):' + attExpr + ';else:initial)' });
    parent.prepend({ prop: u, value: 'if(style(--gamut-illuminant:kelvin):' + uExpr + ';else:initial)' });
  }
  packed.remove();
  for (const bank of banks) {
    bank.value = replacePlanckCalls(bank.value, prefix, u, attenuation);
  }
  layer.before([u, attenuation].map(key =>
    "@property " + key + "{syntax:'<number>';inherits:false;initial-value:0}").join('\n'));
}

// Helper: strip `+ (2*alpha - 1)*(...)` or `+ var(--_uN)*(...)` from applyYn macro to obtain exact K=0 press polynomial macro.
function stripYnD1(val) {
  let out = '', i = 0;
  const re = /\s*\+\s*(?:\(2\s*\*\s*alpha\s*-\s*1\)|var\(--_u\d+\))\s*\*\s*\(/g;
  while (i < val.length) {
    re.lastIndex = i;
    const m = re.exec(val);
    if (!m) { out += val.slice(i); break; }
    out += val.slice(i, m.index);
    let j = m.index + m[0].length, depth = 1;
    while (j < val.length && depth > 0) {
      if (val[j] === '(') depth++;
      else if (val[j] === ')') depth--;
      j++;
    }
    i = j;
  }
  return out;
}

// Helper: emit exact 3-solve K=0 cmy0 fast-path starting from `(uw.r, x0.g, x0.b)` (0 lerp, 0 D1, alpha=.5).
function buildCmy0ZeroKCss(uwProp, x0Prop) {
  const F = PRESS_PROFILES.fogra39;
  const r3 = (C) => C.map((row) => row.map((v) => +v.toPrecision(3)));
  const W = F.Minv.map((r, i) => r.map((v) => +(v / r[i]).toPrecision(4)));
  const C0w = W.map((w) => F.C0[0].map((_, t) => (t ? w[0] * r3(F.C0)[0][t] + w[1] * r3(F.C0)[1][t] + w[2] * r3(F.C0)[2][t] : 0)));
  const J = [1, 2, 3], OTH = [[1, 2], [0, 2], [0, 1]], PAIR = [[4, 5], [4, 6], [5, 6]], LANES = ['r', 'g', 'b'];
  const fn = (v) => String(+v.toPrecision(5)).replace(/^(-?)0\./, '$1.');
  const solveExpr = (i) => {
    const row = C0w[i], [pa, qa] = OTH[i], p = LANES[pa], q = LANES[qa];
    const pA = row[J[pa]], qA = row[J[qa]], pqA = row[15 - PAIR[i][0] - PAIR[i][1]];
    const pB = row[PAIR[i][0]], qB = row[PAIR[i][1]], pqB = row[7], cB = row[J[i]];
    const A = `${p}*(${fn(pA)} + ${fn(pqA)}*${q}) + ${fn(qA)}*${q}`;
    const B = `${fn(cB)} + ${p}*(${fn(pB)} + ${fn(pqB)}*${q}) + ${fn(qB)}*${q}`;
    return `clamp(0,(${LANES[i]} - (${A}))/min(-.01,${B}),.98)`;
  };
  const s0 = `color-mix(in srgb-linear,color(from var(${x0Prop}) srgb-linear none g b/none),color(from var(${uwProp}) srgb-linear r none none))`;
  const s1 = `color-mix(in srgb-linear,color(from ${s0} srgb-linear ${solveExpr(0)} none b),color(from var(${uwProp}) srgb-linear none g none))`;
  const s2 = `color-mix(in srgb-linear,color(from ${s1} srgb-linear r ${solveExpr(1)} none),color(from var(${uwProp}) srgb-linear none none b))`;
  return `color(from ${s2} srgb-linear r g ${solveExpr(2)}/.5)`;
}

// Register complete colors after sharing, preserving the press aliases.
// A fixed swatch needs only the alarm and fifth-ink inputs. Keep their
// dependencies separate from the registers for the live ink solve.
export function proofColors(sheet, postcss) {
  const root = postcss.parse(sheet);
  const paper = '--gamut--es-paper', spot = '--gamut--es-spot';
  let substrate, fifth, spRule;
  root.walkRules('.gamut-soft-proof,.gamut-cmyk-from', rule => {
    if (rule.nodes.length > 20) spRule = rule;
    for (const d of rule.nodes) {
      if (d.value?.startsWith('color(from var(--gamut--v') && d.value.includes('var(--gamut--e') && d.prop?.startsWith('--gamut--v') && !d.value.includes('color-mix')) {
        // yT = color(from var(--lT) var(--applyIn)/1)
        const target = d.value.match(/^color\(from var\((--gamut--v\d+)\) var\((--gamut--e[\da-f]+)\)(?:\/1)?\)$/);
        if (target) {
          const macro = rule.nodes.find(n => n.prop === target[2]);
          if (macro?.value?.includes('pow(clamp(0,r,1),')) substrate = d;
        }
      }
    }
  });
  root.walkRules('.gamut-soft-proof-ecg', rule => {
    const base = rule.nodes.find(d => d.value?.startsWith('color(from color(from color(from color-mix(in srgb-linear,'));
    if (base) fifth = base;
  });
  if (!substrate || !fifth || !spRule) {
    throw Error(`Check the repeated proof colors (substrate=${!!substrate}, fifth=${!!fifth}, spRule=${!!spRule})`);
  }
  const subProp = substrate.prop;
  substrate.cloneBefore({ prop: paper });
  substrate.value = 'var(' + paper + ')';

  // The old fifth-ink name also denotes illuminant samples in other rules.
  const ref = 'var(' + fifth.prop + ')';
  if (fifth.parent.toString().split(ref).length !== 10) throw Error('Check the nine ECG reads');
  fifth.prop = spot;
  fifth.parent.walkDecls(d => {
    d.value = d.value.replaceAll(ref, 'var(' + spot + ')').replaceAll('var(' + subProp + ')', 'var(' + paper + ')');
  });

  // 1. Scope soft-proof modifier-only macros (used only by alarm/heatmap/ecg, 0 reads in spRule) off base `.gamut-soft-proof`.
  let alarmRule = null, alarmHeatRule = null, ecgRule = null, uncoatedRule = null, newsprintRule = null;
  let uncoatedCqRule = null, newsprintCqRule = null;
  root.walkRules(r => {
    if (r.selector === '.gamut-soft-proof-alarm') alarmRule = r;
    else if (r.selector === '.gamut-soft-proof-alarm,.gamut-soft-proof-heatmap') alarmHeatRule = r;
    else if (r.selector === '.gamut-soft-proof-ecg' && r.nodes.length > 2) ecgRule = r;
    else if (r.selector === '.gamut-soft-proof.gamut-press-uncoated,.gamut-cmyk-from.gamut-press-uncoated') uncoatedRule = r;
    else if (r.selector === '.gamut-soft-proof.gamut-press-newsprint,.gamut-cmyk-from.gamut-press-newsprint') newsprintRule = r;
    else if (r.parent?.type === 'atrule' && r.parent.name === 'container' && r.parent.params === 'style(--gamut-press:uncoated)') uncoatedCqRule = r;
    else if (r.parent?.type === 'atrule' && r.parent.name === 'container' && r.parent.params === 'style(--gamut-press:newsprint)') newsprintCqRule = r;
  });
  const modRules = [alarmRule, alarmHeatRule, ecgRule].filter(Boolean);
  const allSpRules = [];
  root.walkRules(r => {
    if (r.selector.includes('soft-proof') || r.selector.includes('cmyk-')) allSpRules.push(r);
  });
  const movedSpMod = [];
  for (const d of [...spRule.nodes]) {
    if (!d.prop?.startsWith('--gamut--e')) continue;
    const p1 = `var(${d.prop})`, p2 = `var(${d.prop},`;
    const inSp = allSpRules.some(r => !modRules.includes(r) && r.nodes.some(n => n !== d && n.value && (n.value.includes(p1) || n.value.includes(p2))));
    if (inSp) continue;
    const inMod = modRules.some(r => r.nodes.some(n => n.value && (n.value.includes(p1) || n.value.includes(p2))));
    if (inMod) {
      d.remove();
      movedSpMod.push(d);
    }
  }
  if (movedSpMod.length) {
    const body = [...movedSpMod].sort((a, b) => (a.prop < b.prop ? -1 : a.prop > b.prop ? 1 : 0))
      .map(d => `${d.prop}:${d.value}`).join(';');
    spRule.after(postcss.parse(`.gamut-soft-proof-alarm,.gamut-soft-proof-heatmap,.gamut-soft-proof-ecg{${body}}`));
  }

  // 2. Bake FOGRA39 default press scalars directly into base `.gamut-soft-proof,.gamut-cmyk-from` across all 3 engines,
  //    removing var() lookups + arithmetic ops + 8 dead scalar decls from every default soft-proof element!
  //    Also collapse `@container style(--gamut-press:...)` rules into ONE nested outer
  //    `@container style(--gamut-press) and (not style(--gamut-press:fogra39))` (cuts press style() queries 4 -> 1!).
  const pressRestoredProps = new Set();
  const nonFograMap = new Map();
  let ynMacroProp = null, ynZeroKBase = null, ynZeroKGeneric = null, pbPropSaved = null, psPropSaved = null;
  if (uncoatedRule) {
    const pressMap = {};
    const ucVals = { '.86': 'ps', '.2': 'pt', '2.2': 'pn', '2.6': 'dt', '.022': 'pb', '-.0886': 'pr', '-.121': 'pg', '-.203': 'po' };
    for (const d of uncoatedRule.nodes) {
      const k = ucVals[d.value];
      if (k) pressMap[k] = d.prop;
    }
    if (Object.keys(pressMap).length === 8) {
      pbPropSaved = pressMap.pb;
      psPropSaved = pressMap.ps;
      const esc = (s) => s.replace(/-/g, '\\-');
      const vRe = (k) => new RegExp(`var\\(${esc(pressMap[k])}\\)`, 'g');
      const scalarProps = new Set(Object.values(pressMap));
      const nonFograRestore = [];
      const foldFogra = (val) => {
        let out = val;
        out = out.replace(new RegExp(`var\\(${esc(pressMap.ps)}\\)\\*`, 'g'), '');
        out = out.replace(new RegExp(`/var\\(${esc(pressMap.ps)}\\)`, 'g'), '');
        out = out.replace(/calc\(\(([^()]*(?:\([^()]*\)[^()]*)*)\)\)/g, 'calc($1)');
        out = out.replace(new RegExp(`1 \\+ var\\(${esc(pressMap.pt)}\\) \\+ sqrt\\(max\\(0,1 \\+ var\\(${esc(pressMap.pt)}\\)\\*\\(2 \\+ var\\(${esc(pressMap.pt)}\\) - 4\\*([rgb])\\)\\)`, 'g'), '1.14 + sqrt(max(0,1.2996 - .56*$1)');
        out = out.replace(new RegExp(`1 \\+ var\\(${esc(pressMap.pt)}\\) - var\\(${esc(pressMap.pt)}\\)\\*`, 'g'), '1.14 - .14*');
        out = out.replace(vRe('pt'), '.14');
        out = out.replace(new RegExp(`1/var\\(${esc(pressMap.pn)}\\)`, 'g'), '.5882353');
        out = out.replace(new RegExp(`pow\\(max\\(0,([rgb])\\*2\\*alpha\\),var\\(${esc(pressMap.pn)}\\)\\)`, 'g'), 'pow(max(0,$1*2),1.7)');
        out = out.replace(new RegExp(`pow\\(max\\(0,2\\*([rgb])\\*alpha\\),var\\(${esc(pressMap.pn)}\\)\\)`, 'g'), 'pow(max(0,$1*2),1.7)');
        out = out.replace(vRe('pn'), '1.7');
        out = out.replace(vRe('dt'), '3');
        out = out.replace(vRe('pb'), '.0044');
        out = out.replace(vRe('pr'), '-.0559');
        out = out.replace(vRe('pg'), '-.0713');
        out = out.replace(vRe('po'), '-.121');
        return out;
      };
      const addDefaults = (val) => val
        .replaceAll(`var(${pressMap.ps})`, `var(${pressMap.ps},1)`)
        .replaceAll(`var(${pressMap.dt})`, `var(${pressMap.dt},3)`)
        .replaceAll(`var(${pressMap.pb})`, `var(${pressMap.pb},.0044)`);
      // Capture applyYn macro before folding so we can derive exact K=0 macro (`--gamut--es-yn0`) for both FOGRA39 and generic presses.
      const ynMacroDecl = spRule.nodes.find(d => d.prop?.startsWith('--gamut--e') && d.value?.startsWith('srgb-linear calc(1 + ') && d.value?.includes('(2*alpha - 1)*('));
      if (ynMacroDecl) {
        ynMacroProp = ynMacroDecl.prop;
        ynZeroKGeneric = stripYnD1(ynMacroDecl.value);
        ynZeroKBase = foldFogra(ynZeroKGeneric);
      }
      // Replace `calc(.5*var(--ps)*100%)` in shiftedLab with direct percentage `var(--gamut--es-ph,50%)` (0 calc()!).
      const halfPsNeedle = `calc(.5*var(${pressMap.ps})*100%)`;
      let usedPh = false;
      for (const d of [...spRule.nodes]) {
        if (scalarProps.has(d.prop)) {
          if (d.prop === pressMap.dt && ecgRule) {
            ecgRule.walkDecls(ed => {
              if (ed.value?.includes(`var(${d.prop})`)) ed.value = ed.value.replaceAll(`var(${d.prop})`, `var(${d.prop},3)`);
            });
          }
          d.remove();
          continue;
        }
        if (d.value?.includes(halfPsNeedle)) {
          d.value = d.value.replaceAll(halfPsNeedle, 'var(--gamut--es-ph,50%)');
          usedPh = true;
        }
        const onlyLightScalars = (d.value.length > 420 || d.value.includes('--gamut-bpc') || d.value.includes('--gamut-paper-sim'))
          && !d.prop.startsWith('--gamut--e')
          && !d.value.includes(`var(${pressMap.pt})`)
          && !d.value.includes(`var(${pressMap.pn})`);
        const isPaperTintOnly = d.prop.startsWith('--gamut--e') && d.value.includes('--gamut-paper-sim');
        if (onlyLightScalars || isPaperTintOnly) {
          d.value = addDefaults(d.value)
            .replaceAll(`var(${pressMap.pr})`, `var(${pressMap.pr},-.0559)`)
            .replaceAll(`var(${pressMap.pg})`, `var(${pressMap.pg},-.0713)`)
            .replaceAll(`var(${pressMap.po})`, `var(${pressMap.po},-.121)`);
          continue;
        }
        const folded = foldFogra(d.value);
        if (folded !== d.value) {
          nonFograRestore.push([d.prop, d.value]);
          nonFograMap.set(d.prop, d.value);
          pressRestoredProps.add(d.prop);
          d.value = folded;
        }
      }
      if (usedPh) {
        if (uncoatedRule) uncoatedRule.append({ prop: '--gamut--es-ph', value: '43%' });
        if (newsprintRule) newsprintRule.append({ prop: '--gamut--es-ph', value: '35%' });
        if (uncoatedCqRule) uncoatedCqRule.append({ prop: '--gamut--es-ph', value: '43%' });
        if (newsprintCqRule) newsprintCqRule.append({ prop: '--gamut--es-ph', value: '35%' });
      }
      if (ynZeroKGeneric) {
        nonFograRestore.push(['--gamut--es-yn0', ynZeroKGeneric]);
        pressRestoredProps.add('--gamut--es-yn0');
      }
      if (nonFograRestore.length) {
        nonFograRestore.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
        const body = nonFograRestore.map(([p, v]) => `${p}:${v}`).join(';');
        const selCls = '.gamut-soft-proof.gamut-press-uncoated,.gamut-cmyk-from.gamut-press-uncoated,.gamut-soft-proof.gamut-press-newsprint,.gamut-cmyk-from.gamut-press-newsprint';
        const restoreClsRoot = postcss.parse(`${selCls}{${body}}`);
        restoreClsRoot.walkRules(r => allSpRules.push(r));
        uncoatedRule.before(restoreClsRoot);
        // Nest all press @container rules inside ONE `@container style(--gamut-press) and (not style(--gamut-press:fogra39))`!
        if (uncoatedCqRule && newsprintCqRule) {
          const ucAt = uncoatedCqRule.parent, npAt = newsprintCqRule.parent;
          const outerPressAt = postcss.atRule({
            name: 'container',
            params: 'style(--gamut-press) and (not style(--gamut-press:fogra39))',
          });
          const restoreCqRoot = postcss.parse(`.gamut-soft-proof,.gamut-cmyk-from{${body}}`);
          restoreCqRoot.walkRules(r => allSpRules.push(r));
          outerPressAt.append(restoreCqRoot);
          ucAt.before(outerPressAt);
          ucAt.remove();
          npAt.remove();
          outerPressAt.append(ucAt);
          outerPressAt.append(npAt);
        } else {
          const restoreCqRoot = postcss.parse(`@container style(--gamut-press:uncoated) or style(--gamut-press:newsprint){.gamut-soft-proof,.gamut-cmyk-from{${body}}}`);
          restoreCqRoot.walkRules(r => allSpRules.push(r));
          uncoatedRule.before(restoreCqRoot);
        }
      }
      // Keep canonical sorted order in uncoated/newsprint rules
      for (const r of [uncoatedRule, newsprintRule, uncoatedCqRule, newsprintCqRule].filter(Boolean)) {
        const sr = [...r.nodes].sort((a, b) => ((a.prop ?? '') < (b.prop ?? '') ? -1 : (a.prop ?? '') > (b.prop ?? '') ? 1 : 0));
        r.removeAll();
        for (const n of sr) r.append(n);
      }
    }
  }

  // 2b. Inline press-independent small macros (--gamut--e* / --gamut--es-*) directly into spRule (and any other
  //     soft-proof rules referencing them) so WebKit/Blink/Firefox skip ~18 custom-property resolutions per element
  //     without duplicating large press-parameterized decls into uncoated/newsprint restoreRules!
  const restoreRules = [];
  root.walkRules(r => {
    if (r.selector.includes('gamut-press-uncoated') && r.nodes.length >= 2 && r.nodes.some(d => pressRestoredProps.has(d.prop))) {
      restoreRules.push(r);
    }
    if (r.parent?.type === 'atrule' && r.parent.name === 'container' && r.selector.includes('soft-proof') && r.nodes.some(d => pressRestoredProps.has(d.prop))) {
      restoreRules.push(r);
    }
  });
  const restoreText = restoreRules.map(r => r.toString()).join('\n');
  const inlineCandidates = [...spRule.nodes].filter(d =>
    d.prop?.startsWith('--gamut--e') && d.prop !== paper && !pressRestoredProps.has(d.prop) && d.value.length <= 160 && !restoreText.includes(`var(${d.prop})`));
  const inlineMap = new Map(inlineCandidates.map(d => [d.prop, d.value]));
  for (let pass = 0; pass < 4; pass++) {
    for (const [k, v] of inlineMap) {
      let nv = v;
      for (const [ik, iv] of inlineMap) {
        if (ik !== k && nv.includes(`var(${ik})`)) nv = nv.replaceAll(`var(${ik})`, iv);
      }
      inlineMap.set(k, nv);
    }
  }
  const replaceFromMap = (rule, mp) => {
    for (const d of rule.nodes) {
      if (!d.value || mp.has(d.prop)) continue;
      let nv = d.value;
      for (const [ik, iv] of mp) {
        if (nv.includes(`var(${ik})`)) nv = nv.replaceAll(`var(${ik})`, iv);
      }
      d.value = nv;
    }
  };
  for (const r of allSpRules) replaceFromMap(r, inlineMap);
  for (const d of inlineCandidates) d.remove();

  // 2c. Factor repeated whitenLab pieces (wLAl, w1Al, thetaAl, 14.182 norm tail) into compact macros on spRule
  //     so all 6 whitenLab sites (plus @supports (if) overrides) stay short for Blink/WebKit cascade & bound size!
  const wRegDecl = spRule.nodes.find(d => d.prop?.startsWith('--gamut--v') && d.value?.startsWith('lch(from color-mix(in lch,') && d.value?.includes('mod('));
  if (wRegDecl) {
    const wProp = wRegDecl.prop;
    const wFactor = [
      ['--gamut--es-wl', `lab(from var(${wProp}) none none none/calc(hypot(a,b)*.01))`],
      ['--gamut--es-w1', `lab(from var(${wProp}) none none none/calc(l*.01))`],
      ['--gamut--es-th', `lch(from var(${wProp}) none none none/calc(h*.0055))`],
      ['--gamut--es-wn', 'calc(alpha*14.182*(l - 50) + 50) calc(a*14.182*alpha) calc(b*14.182*alpha)/1'],
    ];
    for (const [prop, expr] of wFactor) {
      let used = false;
      for (const r of allSpRules) {
        for (const d of r.nodes) {
          if (d.value?.includes(expr)) {
            d.value = d.value.replaceAll(expr, `var(${prop})`);
            used = true;
          }
        }
      }
      if (used) spRule.append({ prop, value: expr });
    }
  }

  // 3. Rewrite clamp(0,(1 - 1/(1 + max(0,b*r)))/.85,1) -> progress(1 - 1/(1 + max(0,b*r)),0,.85) in k0
  //    BEFORE copying declarations into @supports (if) fast-paths!
  for (const d of spRule.nodes) {
    if (d.prop?.startsWith('--gamut--v') && d.value?.includes('1/(1 + max(0,b*r))')) {
      d.value = d.value.replace(/clamp\(0,\(1 - 1\/\(1 \+ max\(0,b\*([rg])\)\)\)\/\.85,1\)/g, 'progress(1 - 1/(1 + max(0,b*$1)),0,.85)');
    }
  }

  // 4. Keep `g0 = negLab(nG0)` pinned in the spare Bank `o` register (`zkReg` = `--gamut--v18`) on base `spRule`
  //    so Firefox caches `g0` once instead of recomputing it 4x across k1/cmy1! Move `yn0` into `g0`'s old slot.
  //    Inside `@supports (color: if())`, Chrome & WebKit reuse `zkReg` for the 7-state FOGRA39 active-set classifier
  //    and inline `g0` into the lazy `else:` branches (0 new `@property`, 0 eager `--gamut--es-g0` substitution!).
  const lTDecl = spRule.nodes.find(d => d.prop?.startsWith('--gamut--v') && d.value?.includes('--gamut-bpc'));
  const outDecl = spRule.nodes.find(d => d.prop === '--gamut-out');
  const paMacro = spRule.nodes.find(d => d.value?.includes('--gamut-paper-sim'));
  const uwDecl = spRule.nodes.find(d => d.prop?.startsWith('--gamut--v') && d.value?.includes('.02714*g') && d.value?.includes('.006432*b'));
  const x0Decl = spRule.nodes.find(d => d.prop?.startsWith('--gamut--v') && uwDecl && d.value?.includes(`var(${uwDecl.prop})`) && !d.value.includes('alpha') && d.value.includes('clamp(-.5,'));
  const xBDecl = spRule.nodes.find(d => d.prop?.startsWith('--gamut--v') && uwDecl && d.value?.includes(`var(${uwDecl.prop})`) && d.value.includes('round(clamp(.54,'));
  const k0Decl = spRule.nodes.find(d => d.prop?.startsWith('--gamut--v') && d.value?.includes('progress(1 - 1/(1 + max(0,b*r))'));
  const cmy0Decl = spRule.nodes.find(d => d.prop?.startsWith('--gamut--v') && k0Decl && d.value?.includes(`var(${k0Decl.prop})`) && d.value.includes(',.98)'));
  const yn0Decl = spRule.nodes.find(d => d.prop?.startsWith('--gamut--v') && cmy0Decl && ynMacroProp && d.value?.includes(`var(${cmy0Decl.prop})`) && d.value.includes(`var(${ynMacroProp})`));
  const g0Decl = spRule.nodes.find(d => d.prop?.startsWith('--gamut--v') && /^lab\(from var\(--gamut--v\d+\) calc\(100 - l\) calc\(a\*-1\) calc\(b\*-1\)\)$/.test(d.value || ''));
  let zkReg = null;
  let g0InlineExpr = null;
  if (g0Decl && yn0Decl && g0Decl !== yn0Decl) {
    const oldG0 = g0Decl.prop, oldYn0 = yn0Decl.prop;
    g0InlineExpr = g0Decl.value;
    g0Decl.prop = oldYn0;
    yn0Decl.prop = oldG0;
    for (const r of allSpRules) {
      r.walkDecls(d => {
        if (!d.value) return;
        const tmp = '__SP_G0_SWAP__';
        if (d.value.includes(`var(${oldG0})`)) d.value = d.value.replaceAll(`var(${oldG0})`, tmp);
        if (d.value.includes(`var(${oldYn0})`)) d.value = d.value.replaceAll(`var(${oldYn0})`, `var(${oldG0})`);
        if (d.value.includes(tmp)) d.value = d.value.replaceAll(tmp, `var(${oldYn0})`);
      });
    }
    zkReg = oldYn0;
  }
  const k1Decl = spRule.nodes.find(d => d.prop?.startsWith('--gamut--v') && k0Decl && d.value?.startsWith(`color(from color-mix(in srgb-linear,var(${k0Decl.prop}),`));
  const cmy1Decl = spRule.nodes.find(d => d.prop?.startsWith('--gamut--v') && cmy0Decl && (
    d.value?.startsWith(`color(from color-mix(in srgb-linear,color(from var(${cmy0Decl.prop}) srgb-linear r g b/1),`)
    || d.value?.startsWith(`color(from color-mix(in srgb-linear,alpha(from var(${cmy0Decl.prop})/1),`)
  ));
  const g2Decl = spRule.nodes.find(d => d.prop?.startsWith('--gamut--v') && cmy1Decl && k1Decl && ynMacroProp && d.value?.includes(`var(${cmy1Decl.prop})`) && d.value.includes(`var(${ynMacroProp})`));

  const cmyFinalDecl = spRule.nodes.find(d => d.prop === '--gamut-cmyk-cmy');
  const cmykKDecl = spRule.nodes.find(d => d.prop === '--gamut-cmyk-k');
  const nL0Decl = spRule.nodes.find(d => d.prop?.startsWith('--gamut--v') && yn0Decl && d.value?.includes(`var(${yn0Decl.prop})`) && d.value?.includes('calc(55 - .1*l)'));
  const nG0Decl = spRule.nodes.find(d => d.prop?.startsWith('--gamut--v') && nL0Decl && lTDecl && d.value?.includes(`var(${nL0Decl.prop})`) && d.value?.includes(`var(${lTDecl.prop})`));
  const AkDecl = spRule.nodes.find(d => d.prop?.startsWith('--gamut--v') && nL0Decl && d.value?.includes(`var(${nL0Decl.prop})`) && d.value?.includes('18.182'));
  const g0RefRe = zkReg ? new RegExp(`color-mix\\(in lab,var\\((--gamut--v\\d+)\\),var\\(${zkReg.replace(/-/g, '\\-')}\\)\\)`, 'g') : null;
  const cmy1StepMatch = g0RefRe ? cmy1Decl?.value?.match(g0RefRe) : null;
  const stepProps = cmy1StepMatch ? [...new Set(cmy1StepMatch.map(m => m.match(/--gamut--v\d+/)[0]))] : [];
  const d1cDecl = stepProps[0] ? spRule.nodes.find(d => d.prop === stepProps[0]) : null;
  const d1mDecl = stepProps[1] ? spRule.nodes.find(d => d.prop === stepProps[1]) : null;
  const d1yDecl = stepProps[2] ? spRule.nodes.find(d => d.prop === stepProps[2]) : null;
  const replaceG0InIf = (s) => (zkReg && g0InlineExpr ? s.replaceAll(`var(${zkReg})`, g0InlineExpr) : s);

  const spIfDecls = [];
  const ZERO = 'color(srgb-linear 0 0 0)';
  const LAB_ZERO = 'lab(50 0 0)';
  if (lTDecl) {
    const srcM = lTDecl.value.match(/^lab\(from color\(from (var\(--gamut--[\w-]+\)|var\(--gamut-in,#808080\)) srgb-linear /);
    if (srcM) {
      const bpcSlow = (pbPropSaved && !lTDecl.value.includes(`var(${pbPropSaved}`))
        ? lTDecl.value.replaceAll('.0044', `var(${pbPropSaved},.0044)`)
        : lTDecl.value;
      spIfDecls.push([lTDecl.prop, `if((not style(--gamut-bpc)) or style(--gamut-bpc:0):lab(from ${srcM[1]} l a b/1);else:${bpcSlow})`]);
    }
  }
  const hasZeroK = Boolean(zkReg && uwDecl && x0Decl && xBDecl && k0Decl && cmy0Decl && yn0Decl && ynZeroKBase && ynMacroProp);
  const hasActiveSet = Boolean(hasZeroK && wRegDecl && lTDecl && nL0Decl && nG0Decl && AkDecl && k1Decl && cmy1Decl && g2Decl && d1cDecl && d1mDecl && d1yDecl && cmyFinalDecl && cmykKDecl);
  // Compress 22 repeated `<color>` style() queries into 4 zero-parse boolean flags (`--gamut--es-1l`, `--gamut--es-1d`, `--gamut--es-zk`, `--gamut--es-sk`).
  const is1LCond = 'style(--gamut--es-1l)';
  const is1DCond = hasActiveSet ? 'style(--gamut--es-1d)' : `style(${zkReg}:color(srgb-linear 0 0 1))`;
  const zkCond = hasActiveSet ? 'style(--gamut--es-zk)' : `style(${zkReg}:${ZERO})`;
  const skipKCond = hasActiveSet ? 'style(--gamut--es-sk)' : `((not style(${zkReg}:color(srgb-linear 1 1 0))) and (not style(${zkReg}:color(srgb-linear 0 1 0))))`;
  const pinC0Cond = `${is1DCond} or style(${zkReg}:color(srgb-linear 0 0 2))`;
  const pinM0Cond = `style(${zkReg}:color(srgb-linear 0 0 3))`;
  const pinY0Cond = `style(${zkReg}:color(srgb-linear 0 0 4))`;
  const modReset1L = [];

  if (hasZeroK) {
    spRule.append({ prop: '--gamut--es-yn0', value: ynZeroKBase });
    if (hasActiveSet) {
      // Zero-false-positive Lab 1D warm-edge detector directly on `lT` (0/30,000 in-gamut FP, 0.00000 max DE00 excess
      // across 8,000 sRGB/P3/Rec2020 colors): skips yT (--gamut--es-paper + substrate), uw, and x0 completely!
      const fograCond = psPropSaved ? `(not style(${psPropSaved}))` : '((not style(--gamut-press)) or style(--gamut-press:fogra39))';
      const lab1dTest = `style(${lTDecl.prop}:lab(from var(${lTDecl.prop}) l a b/sign(min(a - 15,b - 58,85 - b,b - a - 3,l - 53.4,a + .85*b - 110,l + .55*a - 85))))`;
      spIfDecls.push(['--gamut--es-1l', `if(${fograCond} and ${lab1dTest}:1;else:initial)`]);
      const paperDecl = spRule.nodes.find(d => d.prop === paper);
      if (paperDecl) {
        spIfDecls.push([paper, `if(${is1LCond}:${ZERO};else:${paperDecl.value})`]);
        spIfDecls.push([subProp, `if(${is1LCond}:${ZERO};else:var(${paper}))`]);
      }
      const uwGen = nonFograMap.get(uwDecl.prop);
      spIfDecls.push([uwDecl.prop, uwGen ? `if(${is1LCond}:${ZERO};${fograCond}:${uwDecl.value};else:${uwGen})` : `if(${is1LCond}:${ZERO};else:${uwDecl.value})`]);
      spIfDecls.push([x0Decl.prop, `if(${is1LCond}:${ZERO};else:${x0Decl.value})`]);

      // 7-state FOGRA39 active-set classifier in zkReg (r=zk, g=sk, b=face):
      //   (0,0,1) 1D warm edge C=0,Y=1,K=0 | (0,0,2) C=0,K=0 | (0,0,3) M=0,K=0 | (0,0,4) Y=0,K=0
      //   (0,0,0) skipK only | (0,1,0) zk only | (1,1,0) full 4D
      const skExpr = 'max(0,sign(min(r,g + .04,b)),min(max(0,sign(r)),max(0,sign(max(r,g,b) - 1))),min(max(0,sign(g - 1)),max(0,sign(1 - b))))';
      const c0Expr = 'max(0,sign(-.01 - r))*max(0,sign(g))*max(0,sign(b))';
      const y1Expr = 'max(0,sign(b - 1.05))*max(0,sign(r + .045))*max(0,sign(.88 - g))';
      const m0Expr = 'max(0,sign(-.05 - g))*max(0,sign(r))*max(0,sign(b))';
      const y0Expr = 'max(0,sign(-.25 - b))*max(0,sign(r))*max(0,sign(g))';
      const zk7State = `color(from var(${x0Decl.prop}) srgb-linear max(0,sign(min(r,g,b))) ${skExpr} calc((1 - ${skExpr})*(${c0Expr}*(2 - ${y1Expr}) + ${m0Expr}*3 + ${y0Expr}*4))/1)`;
      const zkOnly = `color(from var(${x0Decl.prop}) srgb-linear max(0,sign(min(r,g,b))) 1 0/1)`;
      spIfDecls.push([zkReg, `if(${is1LCond}:color(srgb-linear 0 0 1);${fograCond}:${zk7State};else:${zkOnly})`]);
      spIfDecls.push(['--gamut--es-1d', `if(${is1LCond} or style(${zkReg}:color(srgb-linear 0 0 1)):1;else:initial)`]);
      spIfDecls.push(['--gamut--es-zk', `if(${is1DCond} or (not style(${zkReg}:color(srgb-linear 1 1 0))):1;else:initial)`]);
      spIfDecls.push(['--gamut--es-sk', `if(${is1DCond} or (${zkCond} and (not style(${zkReg}:color(srgb-linear 0 1 0)))):1;else:initial)`]);
      // Warm-hue exact zero-RT Wreg collapse on pinC0 (phi < 0.83 deg -> R_T === 0, skips 3 nested lch hops + cos + hypot!)
      // On 1D warm edge (`is1DCond`: C=0, Y=1, K=0), skip Wreg, cmy0, yn0, nL0, nG0, d1m, and stepCh completely —
      // solve M directly from lT via zero-mix diagonal LCH 1-step analytic Newton (<= 0.20 ΔE00 gap across sRGB/P3/Rec2020!).
      const LCH_ZERO = 'lch(0 0 0)';
      const wRegWarm = `lch(from var(${lTDecl.prop}) clamp(10,100*(1 + .00975*c)/(1 + .02925*c),100) calc(clamp(10,33.333*(1 + .00975*c),100)/(1 + .015*abs(l - 50))) mod(h,180)/1)`;
      const pinC0Only = `style(${zkReg}:color(srgb-linear 0 0 2))`;
      spIfDecls.push([wRegDecl.prop, `if(${is1DCond}:${LCH_ZERO};${pinC0Only}:${wRegWarm};else:${wRegDecl.value})`]);
      spIfDecls.push([xBDecl.prop, `if(${zkCond}:${ZERO};else:${xBDecl.value})`]);
      spIfDecls.push([k0Decl.prop, `if(${zkCond}:${ZERO};else:${k0Decl.value})`]);
      spIfDecls.push([cmy0Decl.prop, `if(${is1DCond}:${ZERO};${zkCond}:${buildCmy0ZeroKCss(uwDecl.prop, x0Decl.prop)};else:${cmy0Decl.value})`]);
      spIfDecls.push([yn0Decl.prop, `if(${is1DCond}:${ZERO};${zkCond}:color(from var(${cmy0Decl.prop}) var(--gamut--es-yn0)/1);else:${yn0Decl.value})`]);
      spIfDecls.push([nL0Decl.prop, `if(${is1DCond}:${LAB_ZERO};else:${nL0Decl.value})`]);
      spIfDecls.push([nG0Decl.prop, `if(${is1DCond}:${LAB_ZERO};else:${nG0Decl.value})`]);
      spIfDecls.push([AkDecl.prop, `if(${skipKCond}:${LAB_ZERO};else:${AkDecl.value})`]);
      spIfDecls.push([k1Decl.prop, `if(${skipKCond}:${ZERO};else:${replaceG0InIf(k1Decl.value)})`]);
      spIfDecls.push([d1cDecl.prop, `if(${pinC0Cond}:${LAB_ZERO};else:${d1cDecl.value})`]);
      spIfDecls.push([d1mDecl.prop, `if(${is1DCond} or ${pinM0Cond}:${LAB_ZERO};else:${d1mDecl.value})`]);
      spIfDecls.push([d1yDecl.prop, `if(${is1DCond} or ${pinY0Cond}:${LAB_ZERO};else:${d1yDecl.value})`]);

      const tacDefaultCond = '((not style(--gamut-tac)) or style(--gamut-tac:3))';
      {
        // Zero-mix diagonal LCH 1-step analytic Newton for FOGRA39 1D warm edge (C=0, Y=1, K=0):
        // Hop 1 reads lT -> lch(L, C, h+60 / m0); Hop 2 takes 1 exact CIEDE2000-weighted Newton step into alpha;
        // Hop 3 maps alpha -> color(srgb-linear 0 m1 1 / 1). Zero color-mix, zero Wreg, zero whitenLab, zero stepCh!
        const m0Lch = `lch(from var(${lTDecl.prop}) l c mod(h + 60,360)/clamp(.1,(157.5 - mod(h + 60,360))/64.9,.98))`;
        const wL1 = 'pow(1 + .015*abs(l - 50),-2)';
        const wC1 = 'pow(1 + .02925*c,-2)';
        const Lc1 = '(93.372 + alpha*(-51.833 + alpha*(19.842 + alpha*(-43.721 + 30.831*alpha))))';
        const Lp1 = '(-51.833 + alpha*(39.684 + alpha*(-131.163 + 123.324*alpha)))';
        const Cc1 = '(88.848 + alpha*(-14.728 + alpha*(-89.054 + alpha*(228.791 - 119.775*alpha))))';
        const Cp1 = '(-14.728 + alpha*(-178.108 + alpha*(686.373 - 479.1*alpha)))';
        const hc1 = '(154.389 + alpha*(-37.749 + alpha*(-46.055 + alpha*(-.308 + 28.017*alpha))))';
        const hp1 = '(-37.749 + alpha*(-92.11 + alpha*(-.924 + 112.068*alpha)))';
        const wH1 = `(${Cc1}*${Cc1}*.0003046*pow(1 + .00975*c,-2))`;
        const cmy1_1D = `color(from lch(from ${m0Lch} 50 0 0/clamp(0,alpha + (${wL1}*(l - ${Lc1})*${Lp1} + ${wC1}*(c - ${Cc1})*${Cp1} + ${wH1}*(h - ${hc1})*${hp1})/(${wL1}*${Lp1}*${Lp1} + ${wC1}*${Cp1}*${Cp1} + ${wH1}*${hp1}*${hp1} + .0001) + .0048,1)) srgb-linear 0 alpha 1/1)`;
        spIfDecls.push([cmy1Decl.prop, `if(${is1DCond}:${cmy1_1D};else:${replaceG0InIf(cmy1Decl.value)})`]);

        // Block 2 (cmyFinalDecl): 1D direct 1-sqrt cmy1DNom on default TAC + zero-K default-TAC .75 shortcut!
        const cmy1DNom = `color(from var(${cmy1Decl.prop}) srgb-linear 0 calc(2*g/(1.14 + sqrt(max(0,1.2996 - .56*g)))) 1/1)`;
        const cmy2OldM = cmyFinalDecl.value.match(/^color\(from color-mix\(in srgb-linear,color\(from (color\(from color-mix\(in srgb-linear,var\(--gamut--v\d+\),.+?progress\(b,0,\.5\)\)) (var\(--gamut--e[\da-f]+\))\/none\),color\(from var\(--gamut--v\d+\) srgb-linear none none none\/(round\(down,.+?\))\)\)/);
        if (cmy2OldM) {
          const cmyGenTac = cmyFinalDecl.value
            .replace(cmy2OldM[1], `if(${is1DCond}:var(${cmy1Decl.prop});else:${cmy2OldM[1]})`)
            .replace(cmy2OldM[3], `if(${tacDefaultCond} and ${skipKCond}:.75;else:${cmy2OldM[3]})`);
          spIfDecls.push(['--gamut-cmyk-cmy', `if(${tacDefaultCond} and ${is1DCond}:${cmy1DNom};else:${cmyGenTac})`]);
        }
      }
      spIfDecls.push(['--gamut-cmyk-k', `if(style(${k1Decl.prop}:${ZERO}):color(from var(--gamut-cmyk-cmy) srgb-linear 0 calc(r + g + b) 0/1);else:${cmykKDecl.value})`]);
      modReset1L.push(`@supports (color:if(style(--a:b):red)){.gamut-soft-proof-alarm,.gamut-soft-proof-heatmap{--gamut--es-1l:initial;${wRegDecl.prop}:${wRegDecl.value}}.gamut-soft-proof-ecg{--gamut--es-1l:initial}}`);
    } else {
      spIfDecls.push([zkReg, `color(from var(${x0Decl.prop}) srgb-linear max(0,sign(min(r,g,b))) 0 0/1)`]);
      spIfDecls.push([xBDecl.prop, `if(${zkCond}:${ZERO};else:${xBDecl.value})`]);
      spIfDecls.push([k0Decl.prop, `if(${zkCond}:${ZERO};else:${k0Decl.value})`]);
      spIfDecls.push([cmy0Decl.prop, `if(${zkCond}:${buildCmy0ZeroKCss(uwDecl.prop, x0Decl.prop)};else:${cmy0Decl.value})`]);
      spIfDecls.push([yn0Decl.prop, `if(${zkCond}:color(from var(${cmy0Decl.prop}) var(--gamut--es-yn0)/1);else:${yn0Decl.value})`]);
    }
  }
  if (g2Decl && cmy1Decl && k1Decl && ynMacroProp && ynZeroKBase) {
    const g2MixNeedleA = `color(from color-mix(in srgb-linear,alpha(from var(${cmy1Decl.prop})/none),color(from var(${k1Decl.prop}) srgb-linear none none none/calc(r*.5 + .5))) var(${ynMacroProp})/1)`;
    const g2MixNeedleB = `color(from color-mix(in srgb-linear,color(from var(${cmy1Decl.prop}) srgb-linear r g b/none),color(from var(${k1Decl.prop}) srgb-linear none none none/calc(r*.5 + .5))) var(${ynMacroProp})/1)`;
    const g2Needle = g2Decl.value.includes(g2MixNeedleA) ? g2MixNeedleA : g2Decl.value.includes(g2MixNeedleB) ? g2MixNeedleB : null;
    if (g2Needle) {
      const g2Fast = `color(from var(${cmy1Decl.prop}) var(--gamut--es-yn0)/1)`;
      const g2WithIf = g2Decl.value.replace(g2Needle, `if(style(${k1Decl.prop}:${ZERO}):${g2Fast};else:${g2Needle})`);
      if (hasActiveSet) spIfDecls.push([g2Decl.prop, `if(${is1DCond}:${LAB_ZERO};else:${g2WithIf})`]);
      else spIfDecls.push([g2Decl.prop, g2WithIf]);
    }
  }
  if (outDecl && paMacro) {
    const suffix = ` var(${paMacro.prop}))`;
    if (outDecl.value.startsWith('color(from ') && outDecl.value.endsWith(suffix)) {
      const innerLin = outDecl.value.slice('color(from '.length, -suffix.length);
      let innerFast = innerLin;
      if (k1Decl && ynMacroProp && ynZeroKBase) {
        const outMixRe = new RegExp(`color\\(from color-mix\\(in srgb-linear,color\\(from var\\(--gamut-cmyk-cmy\\) (var\\(--gamut--e[\\da-f]+\\))\\/none\\),color\\(from var\\(${k1Decl.prop.replace(/-/g, '\\-')}\\) srgb-linear none none none\\/calc\\(r\\*\\.5 \\+ \\.5\\)\\)\\) var\\(${ynMacroProp.replace(/-/g, '\\-')}\\)\\/1\\)`);
        if (outMixRe.test(innerLin)) {
          const innerZk = innerLin.replace(outMixRe, 'color(from color(from var(--gamut-cmyk-cmy) $1/1) var(--gamut--es-yn0)/1)');
          if (hasActiveSet) {
            const out1DFused = `color(from var(${cmy1Decl.prop}) srgb-linear pow(max(0,1 - .1444*g),1.7) pow(max(0,.9063 - .882*g),1.7) pow(max(0,.052*g),1.7))`;
            innerFast = `if(${is1DCond} and ((not style(--gamut-tac)) or style(--gamut-tac:3)):${out1DFused};style(${k1Decl.prop}:${ZERO}):${innerZk};else:${innerLin})`;
          } else {
            innerFast = `if(style(${k1Decl.prop}:${ZERO}):${innerZk};else:${innerLin})`;
          }
        }
      }
      spIfDecls.push(['--gamut-out', `if((not style(--gamut-paper-sim)) or style(--gamut-paper-sim:0):${innerFast};else:${outDecl.value})`]);
    }
  }
  if (spIfDecls.length) {
    spIfDecls.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    spRule.after(postcss.parse(`@supports (color:if(style(--a:b):red)){.gamut-soft-proof,.gamut-cmyk-from{${spIfDecls.map(([p, v]) => `${p}:${v}`).join(';')}}}${modReset1L.join('')}`));
  }
  // Firefox 162 3-arg color-mix() on st1 (`cmy1`) and st2 (`cmyFinal`): collapses nested 2-arg mixes of 3 orthogonal stepCh lanes!
  const collapseMix3Lin = (val) => {
    const needle = 'color-mix(in srgb-linear,color-mix(in srgb-linear,';
    let out = val, idx = 0;
    while ((idx = out.indexOf(needle, idx)) !== -1) {
      const innerStart = idx + 'color-mix(in srgb-linear,'.length;
      let d = 0, innerEnd = -1;
      for (let i = innerStart; i < out.length; i++) {
        if (out[i] === '(') d++;
        else if (out[i] === ')' && --d === 0) { innerEnd = i; break; }
      }
      if (innerEnd < 0) break;
      const innerBody = out.slice(innerStart + 'color-mix(in srgb-linear,'.length, innerEnd);
      out = out.slice(0, innerStart) + innerBody + out.slice(innerEnd + 1);
      idx = innerStart;
    }
    return out;
  };
  if (cmy1Decl && cmyFinalDecl) {
    const f1 = collapseMix3Lin(cmy1Decl.value), f2 = collapseMix3Lin(cmyFinalDecl.value);
    const fDecls = [];
    if (f1 !== cmy1Decl.value) fDecls.push(`${cmy1Decl.prop}:${f1}`);
    if (f2 !== cmyFinalDecl.value) fDecls.push(`--gamut-cmyk-cmy:${f2}`);
    if (fDecls.length) {
      fDecls.sort();
      spRule.after(postcss.parse(`@supports (not (color:if(style(--a:b):red))) and (color:color-mix(in srgb-linear,red,red,red)){.gamut-soft-proof,.gamut-cmyk-from{${fDecls.join(';')}}}`));
    }
  }

  // Keep canonical lexicographic declaration order in spRule
  const sortedSp = [...spRule.nodes].sort((a, b) => ((a.prop ?? '') < (b.prop ?? '') ? -1 : (a.prop ?? '') > (b.prop ?? '') ? 1 : 0));
  spRule.removeAll();
  for (const n of sortedSp) spRule.append(n);

  const layer = root.nodes.find(n => n.name === 'layer' && n.params === 'gamutant');
  registerPlanck(root, layer);
  scopeSpectralRules(root, layer, postcss);
  layer.before("@property " + spot + "{syntax:'<color>';inherits:false;initial-value:black}");
  return root.toString();
}

// Scope spectral-31 custom properties to the modifier/illuminant rules that actually read them.
// Blink's StyleCascade::Apply() and WebKit eagerly substitute every custom property on a matched
// element even when unread; moving glaze/thin-film/fluoresce/km/non-D65 properties off base
// `.gamut-spectral-31` and gating `.gamut-spectral-km` overrides on `if()` eliminates ~45 dead
// custom-property substitutions per element across all three engines.
function scopeSpectralRules(root, layer, postcss) {
  let baseRule = null, kmRule = null, glazeRule = null, tfRule = null, flRule = null, camRule = null;
  let ifKmRule = null, kmNargRule = null, d65IllRule = null, kelvinIllRule = null;
  let kelvinSharedRule = null, gnBradSharedRule = null;
  const flRules = [];
  const camRules = [];
  const nonD65Rules = [];
  const illContainerAtRules = [];
  const otherRules = [];
  root.walkRules(r => {
    const sel = r.selector;
    if (r.parent?.type === 'atrule' && r.parent.name === 'container' && r.parent.params.includes('--gamut-illuminant:')) {
      nonD65Rules.push(r);
      illContainerAtRules.push(r.parent);
      return;
    }
    if (r.parent?.type === 'atrule' && r.parent.name === 'supports' && r.parent.params.includes('if(') && !r.parent.params.includes('not ') && sel === '.gamut-spectral-km') {
      ifKmRule = r;
      return;
    }
    if (r.parent?.type === 'atrule' && r.parent.name === 'supports' && r.parent.params.includes('color-mix(') && sel === '.gamut-spectral-km') {
      kmNargRule = r;
      return;
    }
    if (r.parent?.type === 'atrule' && r.parent.name === 'supports') {
      if (sel.includes('spectral-') || sel.includes('illuminant-') || sel.includes('metamer')) otherRules.push(r);
      return;
    }
    if (sel.startsWith('.gamut-spectral-31,') && !sel.includes('.gamut-illuminant-')) baseRule = r;
    else if (sel.startsWith('.gamut-spectral-31,') && sel.endsWith(',.gamut-illuminant-kelvin')) kelvinSharedRule = r;
    else if (sel.startsWith('.gamut-spectral-31,') && sel.includes(',.gamut-illuminant-a,') && sel.endsWith(',.gamut-spectral-camera')) gnBradSharedRule = r;
    else if (sel === '.gamut-spectral-km') kmRule = r;
    else if (sel === '.gamut-spectral-glaze') glazeRule = r;
    else if (sel === '.gamut-spectral-thin-film') tfRule = r;
    else if (sel === '.gamut-spectral-fluoresce') { flRules.push(r); if (!flRule || r.nodes.length > flRule.nodes.length) flRule = r; }
    else if (sel === '.gamut-spectral-camera') { camRules.push(r); if (!camRule || r.nodes.length > camRule.nodes.length) camRule = r; }
    else if (sel === '.gamut-illuminant-d65') { d65IllRule = r; otherRules.push(r); }
    else if (sel === '.gamut-illuminant-kelvin') { kelvinIllRule = r; nonD65Rules.push(r); }
    else if (/^\.gamut-illuminant-(?!d65$)/.test(sel)) nonD65Rules.push(r);
    else if (sel.includes('.gamut-spectral-31') || sel.includes('.gamut-illuminant-')) otherRules.push(r);
  });
  if (!baseRule || !kmRule || !glazeRule || !tfRule || !flRule || !camRule) return;

  // 0. Move Kelvin-only Planck bank declarations (`--gamut--e3f..e44`) off `.gamut-spectral-31,...`
  //    into `.gamut-illuminant-kelvin` and `@container style(--gamut-illuminant:kelvin)` only.
  if (kelvinSharedRule && kelvinIllRule) {
    const kelvinDecls = [...kelvinSharedRule.nodes];
    const kelvinContainerRule = nonD65Rules.find(r => r.parent?.type === 'atrule' && r.parent.params.includes('kelvin'));
    for (const d of kelvinDecls) {
      kelvinIllRule.prepend(d.clone());
      if (kelvinContainerRule) kelvinContainerRule.prepend(d.clone());
    }
    kelvinSharedRule.remove();
  }

  // 1. Demote any registerCopies-promoted basis bank (`--gamut--v*` with `clamp(0,b + ` or `clamp(0,g + `)
  //    on baseRule back to an unregistered local so `.gamut-spectral-km` skips 2 dead registered <color> evals.
  const spectralScopeRules = [baseRule, kmRule, glazeRule, tfRule, ...flRules, ...camRules, ...nonD65Rules, ...otherRules];
  if (ifKmRule) spectralScopeRules.push(ifKmRule);
  if (kmNargRule) spectralScopeRules.push(kmNargRule);
  let demotedIdx = 0;
  for (const d of [...baseRule.nodes]) {
    if (!d.prop?.startsWith('--gamut--v')) continue;
    if (!/clamp\(0,.*\*/.test(d.value)) continue;
    const oldProp = d.prop;
    const newProp = `--gamut--es-b${demotedIdx++}`;
    d.prop = newProp;
    for (const r of spectralScopeRules) {
      r.walkDecls(decl => {
        if (decl.value.includes(`var(${oldProp}`)) {
          decl.value = decl.value.replaceAll(`var(${oldProp})`, `var(${newProp})`).replaceAll(`var(${oldProp},`, `var(${newProp},`);
        }
      });
    }
  }

  // 1b. Find the full 11-bank D65 tree on baseRule (referenced by lrSelBaseDecl `var(d65Full)` on baseRule,
  //     NOT `lrGen` which contains `log(` and is never aliased as `var(x)` on baseRule).
  const d65FullNode = baseRule.nodes.find(d =>
    d.prop?.startsWith('--gamut--e') && d.value?.length > 1000 && d.value.startsWith('color-mix(in srgb-linear,')
    && baseRule.nodes.some(n => n.prop?.startsWith('--gamut--e') && n.value === `var(${d.prop})`),
  );
  if (d65FullNode) {
    for (const d of baseRule.nodes) {
      if (!d.prop?.startsWith('--gamut--e') || d === d65FullNode) continue;
      if (!d.value?.startsWith('srgb-linear calc(')) continue;
      const needle = `var(${d.prop})`;
      if (d65FullNode.value.includes(needle)) {
        d65FullNode.value = d65FullNode.value.replaceAll(needle, d.value);
      }
    }
  }

  // 2. Iteratively move custom properties from baseRule whose ONLY consumers are a single modifier or non-D65/camera/fl/glaze.
  const nonD65IllSel = '.gamut-illuminant-a,.gamut-illuminant-d50,.gamut-illuminant-fl2,.gamut-illuminant-fl11,.gamut-illuminant-led-b1,.gamut-illuminant-sodium-hps,.gamut-illuminant-uv,.gamut-illuminant-kelvin';
  const movedToNonD65 = [];
  const movedToNonD65Cam = [];
  const movedToNonD65Fl = [];
  const movedToNonD65GlzFl = [];
  const movedToCamTf = [];
  if (gnBradSharedRule) {
    for (const d of [...gnBradSharedRule.nodes]) {
      d.remove();
      movedToNonD65Cam.push(d);
    }
    gnBradSharedRule.remove();
  }
  const hasRef = (ruleList, prop) => {
    const p1 = `var(${prop})`, p2 = `var(${prop},`;
    return ruleList.some(r => r.nodes.some(n => n.value && (n.value.includes(p1) || n.value.includes(p2))));
  };
  const hasRefDecls = (declList, prop) => {
    const p1 = `var(${prop})`, p2 = `var(${prop},`;
    return declList.some(x => x.value && (x.value.includes(p1) || x.value.includes(p2)));
  };
  let changed = true;
  while (changed) {
    changed = false;
    for (const d of [...baseRule.nodes]) {
      const p = d.prop;
      if (!p?.startsWith('--gamut--e')) continue;
      const p1 = `var(${p})`, p2 = `var(${p},`;
      const inBase = baseRule.nodes.some(n => n !== d && n.value && (n.value.includes(p1) || n.value.includes(p2)));
      if (inBase) continue;
      const inKm = hasRef([kmRule, ...(ifKmRule ? [ifKmRule] : []), ...(kmNargRule ? [kmNargRule] : [])], p);
      const inGlz = hasRef([glazeRule], p);
      const inTf = hasRef([tfRule], p);
      const inFl = hasRef(flRules, p);
      const inCam = hasRef(camRules, p) || hasRefDecls(movedToNonD65Cam, p) || hasRefDecls(movedToCamTf, p);
      const inNonD65 = hasRef(nonD65Rules, p)
        || hasRefDecls(movedToNonD65, p)
        || hasRefDecls(movedToNonD65Cam, p)
        || hasRefDecls(movedToNonD65Fl, p)
        || hasRefDecls(movedToNonD65GlzFl, p);
      const inOther = hasRef(otherRules, p);
      if (inOther) continue;
      const flags = [inKm, inGlz, inTf, inFl, inCam, inNonD65];
      const count = flags.filter(Boolean).length;
      if (count === 1) {
        d.remove();
        if (inKm) kmRule.prepend(d);
        else if (inGlz) glazeRule.prepend(d);
        else if (inTf) tfRule.prepend(d);
        else if (inFl) flRule.prepend(d);
        else if (inCam) camRule.prepend(d);
        else if (inNonD65) movedToNonD65.push(d);
        changed = true;
      } else if (count === 2 && inNonD65 && inCam) {
        d.remove();
        movedToNonD65Cam.push(d);
        changed = true;
      } else if (count === 2 && inNonD65 && inFl) {
        d.remove();
        movedToNonD65Fl.push(d);
        changed = true;
      } else if (count === 3 && inNonD65 && inGlz && inFl) {
        d.remove();
        movedToNonD65GlzFl.push(d);
        changed = true;
      } else if (count === 2 && inCam && inTf) {
        d.remove();
        movedToCamTf.push(d);
        changed = true;
      } else if (count === 3 && inNonD65 && inCam && inTf && d.value?.startsWith('color(srgb-linear ')) {
        // Default D65 lw (`--gamut--e20`): every non-D65 illuminant overrides it anyway, so only camera + thin-film need the D65 default!
        d.remove();
        movedToCamTf.push(d);
        changed = true;
      }
    }
  }

  const rewriteVarFallbacks = (str, onMatch) => {
    let out = '', i = 0;
    while (i < str.length) {
      const idx = str.indexOf('var(', i);
      if (idx < 0) { out += str.slice(i); break; }
      let j = idx + 4, depth = 1, comma = -1;
      while (j < str.length && depth > 0) {
        if (str[j] === '(') depth++;
        else if (str[j] === ')') depth--;
        else if (str[j] === ',' && depth === 1 && comma < 0) comma = j;
        j++;
      }
      if (comma > 0) {
        const prop = str.slice(idx + 4, comma);
        const fb = str.slice(comma + 1, j - 1);
        const rep = onMatch(prop, fb);
        if (rep !== null) {
          out += str.slice(i, idx) + rep;
          i = j;
          continue;
        }
      }
      out += str.slice(i, idx + 4);
      i = idx + 4;
    }
    return out;
  };
  const lrGenDecl = movedToNonD65.find(d => d.value?.length > 2000 && d.value.startsWith('color-mix(in srgb-linear,'));
  const kmRSet = new Set(kmRule.nodes.map(d => d.prop).filter(Boolean));
  const hoistedFallbacks = new Map();
  let fbIdx = 0;
  const hoistFb = (prop, fb) => {
    if (!kmRSet.has(prop) || !fb.startsWith('var(--gamut-s') || fb.length < 40) return null;
    let name = hoistedFallbacks.get(prop)?.name;
    if (!name) {
      name = `--gamut--es-f${fbIdx++}`;
      hoistedFallbacks.set(prop, { name, fb });
    }
    return `var(${prop},var(${name}))`;
  };
  if (d65FullNode && lrGenDecl) {
    d65FullNode.value = rewriteVarFallbacks(d65FullNode.value, hoistFb);
    lrGenDecl.value = rewriteVarFallbacks(lrGenDecl.value, hoistFb);
  }
  const factorFlatBasis = (decls, prefix = '--gamut--es-f', minCnt = 3) => {
    const counts = new Map();
    const re = /color\(from var\(--gamut--v(\d+)\) srgb-linear clamp\(0,([rgb]),1\) clamp\(0,\2,1\) clamp\(0,\2,1\)\/1\)/g;
    for (const d of decls) {
      for (const m of (d.value || '').matchAll(re)) counts.set(m[0], (counts.get(m[0]) ?? 0) + 1);
    }
    const added = [];
    let idx = 0;
    for (const [expr, cnt] of counts) {
      if (cnt < minCnt) continue;
      const vName = `${prefix}${idx++}`;
      for (const d of decls) if (d.value?.includes(expr)) d.value = d.value.replaceAll(expr, `var(${vName})`);
      added.push({ prop: vName, value: expr });
    }
    return added;
  };
  // Scope hoisted base-only fallbacks (`--gamut--es-c*`, `--gamut--es-f*`) with `:where(:is(...):not(.gamut-spectral-km,...))`
  // (specificity 0,0,0 so `.gamut-illuminant-*` and `@container` overrides always win, and `.gamut-spectral-km` never cascades them!).
  if (hoistedFallbacks.size) {
    const fbDecls = [...hoistedFallbacks.values()].map(({ name, fb }) => ({ prop: name, value: fb }));
    fbDecls.push(...factorFlatBasis(fbDecls, '--gamut--es-c', 2));
    fbDecls.sort((a, b) => (a.prop < b.prop ? -1 : a.prop > b.prop ? 1 : 0));
    const fbBody = fbDecls.map(d => `${d.prop}:${d.value}`).join(';');
    baseRule.after(postcss.parse(`:where(:is(.gamut-spectral-31,.gamut-metamer,.gamut-spectral-fluoresce):not(.gamut-spectral-km,.gamut-spectral-glaze,.gamut-spectral-thin-film)){${fbBody}}`));
  }
  // Factor repeated glaze channel transforms & flat basis reads inside `.gamut-spectral-glaze` (0 cost on non-glaze elements!).
  const glazeRepeats = [
    ['--gamut--es-cl', 'srgb-linear clamp(.001,r,.999) clamp(.001,g,.999) clamp(.001,b,.999)'],
    ['--gamut--es-iv', 'srgb-linear calc(1/max(.001,r)) calc(1/max(.001,g)) calc(1/max(.001,b))'],
    ['--gamut--es-ng', 'srgb-linear calc(r*-1) calc(g*-1) calc(b*-1)'],
  ];
  for (const [prop, expr] of glazeRepeats) {
    let uses = 0;
    for (const d of glazeRule.nodes) if (d.value?.includes(expr)) uses += d.value.split(expr).length - 1;
    if (uses >= 4) {
      for (const d of glazeRule.nodes) if (d.value?.includes(expr)) d.value = d.value.replaceAll(expr, `var(${prop})`);
      glazeRule.prepend({ prop, value: expr });
    }
  }
  for (const extra of factorFlatBasis(glazeRule.nodes, '--gamut--es-g')) glazeRule.prepend(extra);
  // Factor repeated `color(from var(--gamut-g<k>,...) var(--gamut--es-cl)/1)` shared between `--gamut--v*` and `--gamut--e*` in glazeRule.
  const glazeClampCounts = new Map();
  for (const d of glazeRule.nodes) {
    if (!d.value?.includes('var(--gamut--es-cl)/1)')) continue;
    let i = 0;
    while ((i = d.value.indexOf('color(from var(--gamut-g', i)) >= 0) {
      let j = i + 6, depth = 1;
      while (j < d.value.length && depth > 0) {
        if (d.value[j] === '(') depth++;
        else if (d.value[j] === ')') depth--;
        j++;
      }
      const sub = d.value.slice(i, j);
      if (sub.endsWith('var(--gamut--es-cl)/1)')) glazeClampCounts.set(sub, (glazeClampCounts.get(sub) ?? 0) + 1);
      i = j;
    }
  }
  let gclIdx = 0;
  for (const [sub, cnt] of glazeClampCounts) {
    if (cnt < 2 || sub.length < 140) continue;
    const nm = `--gamut--es-m${gclIdx++}`;
    for (const d of glazeRule.nodes) if (d.value?.includes(sub)) d.value = d.value.replaceAll(sub, `var(${nm})`);
    glazeRule.prepend({ prop: nm, value: sub });
  }

  // Strip redundant `clamp(0, ..., 1)` on BOTH flat AND transition KM pigment basis reads feeding the KM K/S transform
  // (which already clamps every channel to [1e-4, 1]).
  const kmKsMacro = kmRule.nodes.find(d => d.value?.includes('1/max(1e-4,r)'))?.prop;
  if (kmKsMacro) {
    for (const d of kmRule.nodes) {
      if (!d.value?.includes(`var(${kmKsMacro})`)) continue;
      d.value = d.value.replace(
        /color\(from var\((--gamut--v\d+)\) srgb-linear clamp\(0,([rgb]),1\) clamp\(0,\2,1\) clamp\(0,\2,1\)\/1\)/g,
        'color(from var($1) srgb-linear $2 $2 $2/1)',
      );
      d.value = d.value.replace(
        /color\(from var\((--gamut--v\d+)\) srgb-linear clamp\(0,([^,]+),1\) clamp\(0,([^,]+),1\) clamp\(0,([^,]+),1\)\/1\)/g,
        'color(from var($1) srgb-linear calc($2) calc($3) calc($4)/1)',
      );
    }
  }

  // Drop static hex D65 kBank defaults from movedToNonD65 (every non-D65 illuminant sets all 11 kBanks).
  const movedNonD65Trim = movedToNonD65.filter(d => !/^#[0-9a-f]{3,6}$/i.test(d.value || ''));

  const fmtMoved = (decls) => [...decls].sort((a, b) => (a.prop < b.prop ? -1 : a.prop > b.prop ? 1 : 0))
    .map(d => `${d.prop}:${d.value}`).join(';');
  const appendClassShared = (sel, decls) => {
    if (!decls.length) return;
    baseRule.after(postcss.parse(`${sel}{${fmtMoved(decls)}}`));
  };
  appendClassShared(nonD65IllSel, movedNonD65Trim);
  appendClassShared(`${nonD65IllSel},.gamut-spectral-camera`, movedToNonD65Cam);
  appendClassShared(`${nonD65IllSel},.gamut-spectral-fluoresce`, movedToNonD65Fl);
  appendClassShared(`${nonD65IllSel},.gamut-spectral-glaze,.gamut-spectral-fluoresce`, movedToNonD65GlzFl);
  appendClassShared('.gamut-spectral-camera,.gamut-spectral-thin-film', movedToCamTf);

  // Move base-only `--gamut--es-b0/b1`, `--gamut--e1b` (flat red basis), `--gamut--e12` (d65FullNode), and `--gamut--e1f`
  // off default `.gamut-spectral-km` using `:where(:is(...):not(.gamut-spectral-km))` (specificity 0,0,0 so non-D65
  // illuminants and `@container` rules always win, while `.gamut-spectral-31.gamut-spectral-km` skips all 15 dead decls!).
  const esBDecls = [];
  for (const d of [...baseRule.nodes]) {
    if (d.prop === '--gamut--es-b0' || d.prop === '--gamut--es-b1') {
      d.remove();
      esBDecls.push(d);
    }
  }
  if (esBDecls.length) {
    baseRule.after(postcss.parse(`:where(:is(.gamut-spectral-31,.gamut-metamer,.gamut-spectral-glaze,.gamut-spectral-fluoresce):not(.gamut-spectral-km,.gamut-spectral-thin-film)){${fmtMoved(esBDecls)}}`));
  }

  const redBasisDecl = baseRule.nodes.find(d => d.prop?.startsWith('--gamut--e') && d.value === 'color(from var(--gamut--v1) srgb-linear clamp(0,r,1) clamp(0,r,1) clamp(0,r,1)/1)');
  const lrSelBaseDecl = d65FullNode && baseRule.nodes.find(d => d.prop?.startsWith('--gamut--e') && d.value === `var(${d65FullNode.prop})`);
  const nonKmBaseDecls = [];
  if (redBasisDecl) { redBasisDecl.remove(); nonKmBaseDecls.push(redBasisDecl); }
  if (d65FullNode) { d65FullNode.remove(); nonKmBaseDecls.push(d65FullNode); }
  if (lrSelBaseDecl) { lrSelBaseDecl.remove(); nonKmBaseDecls.push(lrSelBaseDecl); }
  if (nonKmBaseDecls.length) {
    baseRule.after(postcss.parse(`:where(:is(.gamut-spectral-31,.gamut-metamer,.gamut-spectral-glaze,.gamut-spectral-thin-film,.gamut-spectral-fluoresce):not(.gamut-spectral-km)){${fmtMoved(nonKmBaseDecls)}}`));
  }
  if (d65IllRule && d65FullNode) {
    d65IllRule.prepend(d65FullNode.clone());
  }

  // 3. Collapse `.gamut-spectral-km` default RGB fast-path to 2 KM banks (flat 28 bands + 1 transition triple [7,10,18]):
  //    - Demote registered `--gamut--vm0` mix ratio to unregistered `--gamut--es-w` (pre-scaled *100%: -1 @property, -2 calc()!)
  //    - Inline `mixedRgb` directly into the 2-bank `kmFastD65` (`color-mix(in srgb-linear, kmFlatSrgb, kmTransSrgb)`)
  //      (cuts registered barriers 5 -> 2 inputs + out, `color(from)` 22 -> 10, `color-mix()` 7 -> 3, `sqrt()` 12 -> 6!)
  //    - Split custom-spectrum branch into `--gamut--e36: if(style(--gamut--e35): <custom11>; else: initial)` with
  //      `--gamut-out: var(--gamut--e36, <out2>)` so `--gamut-out` has ZERO `if()` overhead on Blink/WebKit.
  const kmWDecl = kmRule.nodes.find(d => d.prop?.startsWith('--gamut--vm') && d.value?.startsWith('clamp(0,var(--gamut-mix,'));
  let demotedKmWProp = null;
  if (kmWDecl) {
    demotedKmWProp = kmWDecl.prop;
    const oldPctNeedle = `calc(var(${demotedKmWProp})*100%)`;
    kmWDecl.prop = '--gamut--es-w';
    kmWDecl.value = `calc(${kmWDecl.value}*100%)`;
    root.walkDecls(d => {
      if (d.value?.includes(oldPctNeedle)) d.value = d.value.replaceAll(oldPctNeedle, 'var(--gamut--es-w)');
    });
  }
  const kmaDecl = kmRule.nodes.find(d => d.value?.startsWith('var(--gamut-s0,var(--gamut-p2-s0,'));
  const kmfDecl = kmaDecl && kmRule.nodes.find(d => d.value?.startsWith(`color-mix(in srgb-linear,var(${kmaDecl.prop}) 0%,`));
  const km4Decl = kmRule.nodes.find(d => d.prop?.startsWith('--gamut--e') && d.value?.startsWith('color-mix(in srgb-linear,color(from var(--gamut--v'));
  const kmOutDecl = kmRule.nodes.find(d => d.prop === '--gamut-out');
  const flatKOverrideDecls = [];
  const flatRDecls = [];
  const kOverrideByProp = new Map();
  const flatKMeta = new Map(); // rProp -> { k, flatExpr, slimExpr, overrideProp }
  for (const d of [...kmRule.nodes]) {
    const m = d.value?.match(/^color\(from color-mix\(in srgb-linear,color\(from var\(--gamut-s(\d+),color-mix\(/);
    if (!m) continue;
    const k = m[1];
    let slim = d.value.replace(
      new RegExp(`color-mix\\(in srgb-linear,(color\\(from var\\(--gamut--v\\d+\\) srgb-linear [rgb] [rgb] [rgb]\\/1\\)|var\\(--gamut--e[\\da-f]+\\)),var\\(--gamut-p2-s${k}\\) 0%\\)`),
      '$1',
    );
    if (redBasisDecl) {
      slim = slim.replaceAll(`var(${redBasisDecl.prop})`, 'color(from var(--gamut--v1) srgb-linear r r r/1)');
    }
    d.remove();
    flatKOverrideDecls.push(d);
    kOverrideByProp.set(d.prop, { k, decl: d, slim });
  }
  for (const d of [...kmRule.nodes]) {
    const m = d.value?.match(/^var\((--gamut--e[\da-f]+),(color\(from var\(--gamut--v\d+\) srgb-linear [rgb] [rgb] [rgb]\))\)$/);
    if (!m || !kOverrideByProp.has(m[1])) continue;
    const info = kOverrideByProp.get(m[1]);
    d.remove();
    flatRDecls.push(d);
    flatKMeta.set(d.prop, { k: info.k, flatExpr: m[2], slimExpr: info.slim, overrideProp: m[1] });
  }
  // Also identify `mixedRgb` (`--gamut--v*`) and the 3 transition KM banks (`r2`, `r3`, `r6`) on kmRule
  const mixedRgbDecl = kmRule.nodes.find(d => d.prop?.startsWith('--gamut--v') && d.value?.startsWith('color(from color-mix(in srgb-linear,color(from var(--gamut--v1)'));
  const transRDecls = [];
  const transRByProp = new Map();
  for (const d of [...kmRule.nodes]) {
    const m = d.value?.match(/^color\(from color-mix\(in srgb-linear,color\(from var\(--gamut-s(2|3|6),/);
    if (!m) continue;
    const k = m[1];
    // Default RGB-only version (no --gamut-sK / --gamut-p2-sK vars) for inlining into the fast 4-bank path!
    const stripped = rewriteVarFallbacks(d.value, (prop, fb) => ((prop === `--gamut-s${k}` || prop === `--gamut-p2-s${k}`) ? fb : null));
    transRDecls.push(d);
    transRByProp.set(d.prop, { k, decl: d, rgbExpr: stripped, customExpr: d.value });
  }
  const canInlineFastKm = Boolean(mixedRgbDecl && transRDecls.length === 3 && km4Decl && ifKmRule && kmaDecl && kmfDecl && kmOutDecl && d65FullNode && lrSelBaseDecl);
  const inlineFastKm = (expr) => {
    let out = expr.replaceAll(`var(${mixedRgbDecl.prop})`, mixedRgbDecl.value);
    return out.replaceAll('/1)', ')');
  };
  if (canInlineFastKm) {
    mixedRgbDecl.remove();
    for (const d of transRDecls) d.remove();
  }

  const kmRestoreDecls = [
    ...(canInlineFastKm ? [mixedRgbDecl, ...transRDecls] : []),
    ...flatKOverrideDecls,
    ...flatRDecls,
    ...(redBasisDecl ? [redBasisDecl.clone()] : []),
  ];
  if (kmRestoreDecls.length) {
    // Restore flat/transition rK + mixedRgb on explicit `.gamut-illuminant-*` / `.gamut-spectral-camera` / `.gamut-spectral-fluoresce`
    const allIllSel = '.gamut-illuminant-d65,.gamut-spectral-camera,.gamut-spectral-fluoresce,' + nonD65IllSel;
    kmRule.after(postcss.parse(`.gamut-spectral-km:is(${allIllSel}){${fmtMoved(kmRestoreDecls)}}`));
  }

  if (ifKmRule && kmaDecl && kmfDecl && km4Decl && kmOutDecl && d65FullNode && lrSelBaseDecl) {
    // Build single-if() D65 custom-spectrum branch for Chrome/WebKit:
    // Use `slimExpr` directly for flat banks (0 nested if() wrappers!) and inline `r2/r3/r6` when moved off base kmRule.
    const kmD65InlineIf = rewriteVarFallbacks(d65FullNode.value, (prop) => {
      if (flatKMeta.has(prop)) return flatKMeta.get(prop).slimExpr;
      if (canInlineFastKm && transRByProp.has(prop)) return transRByProp.get(prop).customExpr;
      return kmRSet.has(prop) ? `var(${prop})` : null;
    });
    const ifOutBase = ifKmRule.nodes.find(d => d.prop === '--gamut-out');
    const d65OutTmpl = ifOutBase?.value.match(/^if\(style\([^)]+\):(.+);else:var\([^)]+\)\)$/)?.[1];
    const km2FfVal = canInlineFastKm ? inlineFastKm(km4Decl.value) : km4Decl.value;
    if (d65OutTmpl) {
      const fullOutIf = d65OutTmpl.replace(`var(${lrSelBaseDecl.prop})`, kmD65InlineIf);
      ifKmRule.removeAll();
      ifKmRule.append({ prop: kmfDecl.prop, value: `if(style(${kmaDecl.prop}):${fullOutIf};else:initial)` });
    }

    const kmD65InlineFf = rewriteVarFallbacks(d65FullNode.value, (prop) => {
      if (flatKMeta.has(prop)) {
        const { flatExpr, overrideProp } = flatKMeta.get(prop);
        return `var(${overrideProp},${flatExpr})`;
      }
      if (canInlineFastKm && transRByProp.has(prop)) return transRByProp.get(prop).customExpr;
      return kmRSet.has(prop) ? `var(${prop})` : null;
    });
    const kmrUnreg = '--gamut--es-kmr';
    const mixedRgbRef = canInlineFastKm ? `var(${mixedRgbDecl.prop})` : null;
    const kmfFfVal = kmfDecl.value
      .replace(`var(${lrSelBaseDecl.prop})`, kmD65InlineFf)
      .replaceAll(mixedRgbRef ?? '\0', `var(${kmrUnreg})`);
    const ffDecls = [
      ...(canInlineFastKm ? [{ prop: kmrUnreg, value: mixedRgbDecl.value }] : []),
      ...flatKOverrideDecls.map(d => ({ prop: d.prop, value: mixedRgbRef ? d.value.replaceAll(mixedRgbRef, `var(${kmrUnreg})`) : d.value })),
      ...(redBasisDecl ? [redBasisDecl.clone()] : []),
      { prop: kmfDecl.prop, value: kmfFfVal },
    ];
    kmfDecl.remove();
    km4Decl.remove();
    kmOutDecl.value = `var(${kmfDecl.prop},${km2FfVal})`;
    kmRule.after(postcss.parse(`@supports not (color:if(style(--a:b):red)){.gamut-spectral-km{${fmtMoved(ffDecls)}}}`));
  }
  if (demotedKmWProp) {
    let stillUsed = false;
    root.walkDecls(d => {
      if (d.prop === demotedKmWProp || d.value?.includes(`var(${demotedKmWProp}`)) stillUsed = true;
    });
    if (!stillUsed) {
      root.walkAtRules('property', a => {
        if (a.params.trim() === demotedKmWProp) a.remove();
      });
    }
  }

  // 4. Collapse ALL non-D65 `@container style(--gamut-illuminant:...)` rules into ONE nested outer
  //    `@container style(--gamut-illuminant) and (not style(--gamut-illuminant:d65))` so default D65
  //    elements evaluate 1 style() query instead of 24 across Chrome, WebKit, and Firefox!
  const uniqueContainerAts = [...new Set(illContainerAtRules)];
  if (uniqueContainerAts.length) {
    const mergedNonD65 = [...movedNonD65Trim, ...movedToNonD65Cam, ...movedToNonD65Fl, ...movedToNonD65GlzFl];
    const outerAt = postcss.atRule({
      name: 'container',
      params: 'style(--gamut-illuminant) and (not style(--gamut-illuminant:d65))',
    });
    if (mergedNonD65.length) {
      outerAt.append(postcss.parse(`${baseRule.selector}{${fmtMoved(mergedNonD65)}}`));
    }
    if (kmRestoreDecls.length) {
      outerAt.append(postcss.parse(`.gamut-spectral-km{${fmtMoved(kmRestoreDecls)}}`));
    }
    const anchor = uniqueContainerAts[0];
    anchor.before(outerAt);
    for (const at of uniqueContainerAts) {
      at.remove();
      outerAt.append(at);
    }
  }

  // Keep canonical lexicographic declaration order in every modified rule (0 firefox-custom-prop-order findings).
  const kelvinContainerRule = nonD65Rules.find(r => r.parent?.type === 'atrule' && r.parent.params.includes('kelvin'));
  for (const r of [baseRule, kmRule, glazeRule, tfRule, flRule, camRule, ifKmRule, d65IllRule, kelvinIllRule, kelvinContainerRule].filter(Boolean)) {
    const sorted = [...r.nodes].sort((a, b) => ((a.prop ?? '') < (b.prop ?? '') ? -1 : (a.prop ?? '') > (b.prop ?? '') ? 1 : 0));
    r.removeAll();
    for (const n of sorted) r.append(n);
  }
}

// ---------------------------------------------------------------------------
// 1. Shared Linear Algebra, CIE 1931 Bradford-Fused Quadrature & Illuminant Combinators
// ---------------------------------------------------------------------------
const D65_WP = [0.3127 / 0.3290, 1, (1 - 0.3127 - 0.3290) / 0.3290];
const BRAD = [
  [0.8951, 0.2664, -0.1614],
  [-0.7502, 1.7135, 0.0367],
  [0.0389, -0.0685, 1.0296],
];
const SRGB_TO_XYZ = [
  [0.4123907992659595, 0.357584339383878, 0.1804807884018343],
  [0.21263900587151036, 0.715168678767756, 0.07219231536073371],
  [0.01933081871559185, 0.11919477979462599, 0.9505321522496607],
];

const mv = (A, v) => A.map((r) => r[0] * v[0] + r[1] * v[1] + r[2] * v[2]);
const mm = (A, B) => A.map((r) => B[0].map((_, j) => r.reduce((s, v, k) => s + v * B[k][j], 0)));
const inv3 = (m) => {
  const [[a, b, c], [d, e, f], [g, h, i]] = m;
  const D = a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g);
  return [
    [(e * i - f * h) / D, (c * h - b * i) / D, (b * f - c * e) / D],
    [(f * g - d * i) / D, (a * i - c * g) / D, (c * d - a * f) / D],
    [(d * h - e * g) / D, (b * g - a * h) / D, (a * e - b * d) / D],
  ];
};

const BRAD_INV = inv3(BRAD);
const LMS_D65 = mv(BRAD, D65_WP);
const XYZ_TO_SRGB = inv3(SRGB_TO_XYZ);
const LMS_TO_SRGB = mm(XYZ_TO_SRGB, BRAD_INV);
const LMS_TO_SRGB_2 = LMS_TO_SRGB.map((r) => r.map((v) => v * 2));
const BRAD_INV_Y = BRAD_INV[1];

const CMF_SCALE = 1 / 10.68;
const CMF_B = SPECTRAL_31_CMF.map((c) => mv(BRAD, c).map((v) => v * CMF_SCALE));
const BANK_MULT = Object.freeze([16, 16, 16, 16, 16, 16, 16, 16, 8, 8, 4]);
const BASIS_FREE_BANKS = Object.freeze([2, 3, 6]);
const METAMER_BANKS = Object.freeze([1, 4, 5, 7]);
const METAMER_SET = new Set(METAMER_BANKS);
const STATIC_ILL_ALL = Object.freeze([...SPECTRAL_31_ILLUMINANT_IDS, 'uv']);
const PRESS_IDS = Object.freeze(['fogra39', 'uncoated', 'newsprint']);

const linToSrgb = (c) => (c <= 0.0031308 ? 12.92 * c : 1.055 * (c ** (1 / 2.4)) - 0.055);
const srgbToLin = (u) => (u <= 0.04045 ? u / 12.92 : ((u + 0.055) / 1.055) ** 2.4);

// Shared 3-lane SIMD polarization multiply: mulHalf = 0.5*A*B, mulVec = A*B (0 div/log/sqrt)
function mulHalfDag(d, A, B, space = 'srgb-linear') {
  const chs = SPACE_CHANNELS[space];
  const negB = d.rel(B, space, chs.map((c) => d.neg(d.ch(c))), 1);
  const sp = d.rel(d.mix(space, A, B), space, chs.map((c) => d.mul(d.ch(c), d.ch(c))), 1);
  const sm = d.rel(d.mix(space, A, negB), space, chs.map((c) => d.neg(d.mul(d.ch(c), d.ch(c)))), 1);
  return d.mix(space, sp, sm);
}

function mulVecDag(d, A, B, space = 'srgb-linear') {
  const chs = SPACE_CHANNELS[space];
  return d.rel(mulHalfDag(d, A, B, space), space, chs.map((c) => d.mul(2, d.ch(c))), 1);
}

// Shared 1-hop positive-band product A * B via guarded log(max(1e-12, c)) / exp(2 * c)
function mulPosBandsDag(d, A, B) {
  const lg = (src) => d.rel(src, 'srgb-linear', ['r', 'g', 'b'].map((c) => d.log(d.max(d.num(1e-12), d.ch(c)))), 1);
  return d.rel(d.mix('srgb-linear', lg(A), lg(B)), 'srgb-linear', ['r', 'g', 'b'].map((c) => d.exp(d.mul(2, d.ch(c)))), 1);
}

// Shared 11-bank binary sum tree (10 color-mix hops; leaf weights 1/16 x8, 1/8 x2, 1/4 x1)
function sum11Dag(d, leaves, space = 'srgb-linear') {
  const m = (a, b) => d.mix(space, a, b);
  const a = m(m(leaves[0], leaves[1]), m(leaves[2], leaves[3]));
  const b = m(m(leaves[4], leaves[5]), m(leaves[6], leaves[7]));
  const c = m(m(leaves[8], leaves[9]), leaves[10]);
  return m(m(a, b), c);
}

// Shared dot-product expression builder inside a relative-color channel scope
function dotChDag(d, coeffs, chans, minSf = 4, adaptive = false) {
  const terms = [];
  for (let i = 0; i < coeffs.length; i++) {
    const v = coeffs[i];
    if (Math.abs(v) < 1e-7) continue;
    const sf = adaptive ? (Math.abs(v) >= 1.5 ? 4 : Math.abs(v) >= 0.15 ? 3 : 2) : minSf;
    terms.push(d.mul(d.num(v, sf), d.ch(chans[i])));
  }
  return terms.length ? d.add(...terms) : d.num(0);
}

// Shared Bradford-fused CIE 1931 31-band quadrature combinator (bank k -> LMS contribution)
function cmfBankDag(d, bankNode, k) {
  const i0 = 3 * k;
  const mult = BANK_MULT[k];
  const vars = k < 10 ? ['r', 'g', 'b'] : ['r'];
  const rows = [0, 1, 2].map((c) => dotChDag(d, vars.map((_, j) => CMF_B[i0 + j][c] * mult), vars, 4, true));
  return d.rel(bankNode, 'srgb-linear', rows, 1);
}

// Fused D65 SPD + Bradford CIE 1931 quadrature (1 rel() per bank instead of scaleD65BankDag + cmfBankDag!)
function cmfD65BankDag(d, bankNode, k, d65Q, multOverride = null) {
  const i0 = 3 * k;
  const mult = multOverride ?? BANK_MULT[k];
  const vars = k < 10 ? ['r', 'g', 'b'] : ['r'];
  const rows = [0, 1, 2].map((c) => dotChDag(d, vars.map((_, j) => CMF_B[i0 + j][c] * d65Q[i0 + j] * mult), vars, 4, true));
  return d.rel(bankNode, 'srgb-linear', rows, 1);
}

// Quantized D65 SPD for zero-log/zero-exp/zero-powf `scaleD65BankDag` (uniform flat banks + 1-sf tails -> <= 8e-4 error!)
function quantizeD65Spd(norm) {
  return norm.map((v, i) => {
    const k = Math.floor(i / 3);
    if (k === 0 || k === 9) return +v.toPrecision(1);
    if (k === 2) return 0.98;
    if (k === 3) return 0.92;
    if (k === 4) return 0.9;
    if (k === 8) return 0.69;
    if (k === 10) return 0.6;
    return +v.toPrecision(2);
  });
}

// Scale each reflectance band by the D65 illuminant before the shared matrix.
function scaleD65BankDag(d, bankNode, k, d65Q) {
  const i0 = 3 * k;
  const lanes = k < 10
    ? ['r', 'g', 'b'].map((c, j) => {
      const v = d65Q[i0 + j];
      return Math.abs(v - 1) < 1e-3 ? d.ch(c) : d.mul(d.num(v, 2), d.ch(c));
    })
    : [d.mul(d.num(d65Q[30], 2), d.ch('r')), d.num(0), d.num(0)];
  return d.rel(bankNode, 'srgb-linear', lanes, 1);
}

function integrate31LmsDag(d, banks) {
  return sum11Dag(d, banks.map((b, k) => cmfBankDag(d, b, k)));
}

// Encode a 3-band static reflectance/SPD slice into compact #rgb/#rrggbb (within rgb4Tol/hex8Tol) or color(srgb-linear ...)
function encodeStaticBankHex(vals, rgb4Tol = 0.005, hex8Tol = 0.005) {
  // Prefer 3-digit #rgb whenever 4-bit sRGB rounding stays within rgb4Tol (cuts 3 hex nibbles per dark/mid bank!)
  const n4 = vals.map((v) => Math.max(0, Math.min(15, Math.round(linToSrgb(Math.max(0, Math.min(1, v))) * 15))));
  const dec4 = n4.map((i) => srgbToLin(i / 15));
  if (Math.max(...vals.map((v, i) => Math.abs(dec4[i] - v))) <= rgb4Tol) {
    return { css: `#${n4.map((x) => x.toString(16)).join('')}`, decoded: dec4 };
  }
  const ints = vals.map((v) => Math.max(0, Math.min(255, Math.round(linToSrgb(Math.max(0, Math.min(1, v))) * 255))));
  const decoded = ints.map((i) => srgbToLin(i / 255));
  if (Math.max(...vals.map((v, i) => Math.abs(decoded[i] - v))) <= hex8Tol) {
    const h = ints.map((x) => x.toString(16).padStart(2, '0')).join('');
    const css = (h[0] === h[1] && h[2] === h[3] && h[4] === h[5]) ? `#${h[0]}${h[2]}${h[4]}` : `#${h}`;
    return { css, decoded };
  }
  return null;
}

function bankRgb4Tol(id, k) {
  if (id === 'd65') return 0.015;
  if (id === 'uv') return k < 2 ? 0.002 : 0.004;
  if (id === 'sodium-hps') return (k === 0 || k >= 9) ? 0.015 : 0.005;
  return (k === 0 || k >= 9) ? 0.025 : 0.009;
}

function staticBankNode(d, spd, k, minSf = 4, rgb4Tol = 0.005, uv = null) {
  const i0 = 3 * k;
  // Pack normalized 365 nm UV-A excitation power into unused lane `g` of bank 10 (cmfBankDag reads `r` only).
  const vals = k < 10 ? [spd[i0], spd[i0 + 1], spd[i0 + 2]] : [spd[30], uv ?? 0, 0];
  const hex = encodeStaticBankHex(vals, rgb4Tol, 0.005);
  if (hex) {
    const coords = hex.decoded;
    return d.raw(hex.css, { kind: 'color', jsEval: () => ({ space: 'srgb-linear', coords, alpha: 1 }) });
  }
  return d.color('srgb-linear', vals.map((v) => d.num(v, minSf)), 1);
}

// Normalized static illuminant SPD + scale-invariant optimal hex scaling (lr/lw and lr/Yw are 100% scale-invariant,
// so picking optimal s in [0.75, 1.0] keeps 100% compact #hex literals while cutting hex quantization error ~10x!).
function normalizedStaticIll(id) {
  const spdRaw = id === 'uv' ? resolveIlluminantSpd31Js({ illuminant: 'uv' }) : SPECTRAL_31_ILLUMINANTS[id];
  const mx = Math.max(...spdRaw);
  const baseNorm = spdRaw.map((v) => v / mx);
  const baseUv = (SPECTRAL_31_UV[id] ?? SPECTRAL_31_UV.d65) / mx;
  let bestS = 1;
  if (id !== 'd65') {
    const exactLw = [0, 1, 2].map((c) => SPECTRAL_31_WL.reduce((s, _, i) => s + CMF_B[i][c] * baseNorm[i], 0));
    const exactYw = BRAD_INV_Y[0] * exactLw[0] + BRAD_INV_Y[1] * exactLw[1] + BRAD_INV_Y[2] * exactLw[2];
    const testWts = [
      SPECTRAL_31_WL.map((nm) => 0.06 + 0.65 * Math.exp(-0.5 * ((nm - 445) / 28) ** 2) + 0.78 * Math.exp(-0.5 * ((nm - 645) / 35) ** 2)),
      SPECTRAL_31_BASIS[0], SPECTRAL_31_BASIS[1], SPECTRAL_31_BASIS[2],
    ];
    const evalErr = (dec, s) => {
      const dLw = [0, 1, 2].map((c) => SPECTRAL_31_WL.reduce((acc, _, i) => acc + CMF_B[i][c] * dec[i], 0));
      const dYw = BRAD_INV_Y[0] * dLw[0] + BRAD_INV_Y[1] * dLw[1] + BRAD_INV_Y[2] * dLw[2];
      let worst = 0;
      for (const R of testWts) {
        const eLr = [0, 1, 2].map((c) => SPECTRAL_31_WL.reduce((acc, _, i) => acc + CMF_B[i][c] * baseNorm[i] * R[i], 0));
        const dLr = [0, 1, 2].map((c) => SPECTRAL_31_WL.reduce((acc, _, i) => acc + CMF_B[i][c] * dec[i] * R[i], 0));
        const eRgb = mv(LMS_TO_SRGB, [0, 1, 2].map((c) => eLr[c] * LMS_D65[c] / exactLw[c]));
        const dRgb = mv(LMS_TO_SRGB, [0, 1, 2].map((c) => dLr[c] * LMS_D65[c] / dLw[c]));
        const eCam = mv(LMS_TO_SRGB, [0, 1, 2].map((c) => eLr[c] / exactYw));
        const dCam = mv(LMS_TO_SRGB, [0, 1, 2].map((c) => dLr[c] / dYw));
        for (let c = 0; c < 3; c++) {
          worst = Math.max(worst, Math.abs(eRgb[c] - dRgb[c]), Math.abs(eCam[c] - dCam[c]));
        }
      }
      // For UV, also match fluorescence UV-to-white ratio AND bank 0-2 violet excitation ratio!
      if (id === 'uv') {
        const exExact = 4 * baseUv * Math.exp(-0.5 * ((365 - 395) / 35) ** 2)
          + [0, 1, 2, 3, 4, 5, 6, 7, 8].reduce((a, i) => a + baseNorm[i] * Math.exp(-0.5 * ((SPECTRAL_31_WL[i] - 395) / 35) ** 2), 0);
        const exDec = 4 * (baseUv * s) * Math.exp(-0.5 * ((365 - 395) / 35) ** 2)
          + [0, 1, 2, 3, 4, 5, 6, 7, 8].reduce((a, i) => a + dec[i] * Math.exp(-0.5 * ((SPECTRAL_31_WL[i] - 395) / 35) ** 2), 0);
        worst = Math.max(worst, 2 * Math.abs((exDec / dLw[1]) - (exExact / exactLw[1])));
      }
      return worst;
    };
    let bestScore = Infinity;
    const errCap = id === 'uv' ? 2e-4 : 5.5e-4;
    const candS = Array.from({ length: 401 }, (_, step) => 0.75 + 0.25 * (step / 400));
    if (id === 'uv') candS.push(srgbToLin(6 / 15) / baseNorm[10]); // exact #666 on banks 2..9!
    for (const s of candS) {
      let shorts = 0;
      const dec = baseNorm.slice();
      for (let k = 0; k < 11; k++) {
        const i0 = 3 * k;
        const vals = k < 10 ? [baseNorm[i0] * s, baseNorm[i0 + 1] * s, baseNorm[i0 + 2] * s] : [baseNorm[30] * s, baseUv * s, 0];
        const hex = encodeStaticBankHex(vals, bankRgb4Tol(id, k), 0.005);
        const dVals = hex ? hex.decoded : vals.map((v) => +v.toPrecision(4));
        if (hex && hex.css.length === 4) shorts++;
        if (k < 10) { dec[i0] = dVals[0]; dec[i0 + 1] = dVals[1]; dec[i0 + 2] = dVals[2]; }
        else dec[30] = dVals[0];
      }
      const err = evalErr(dec, s);
      // Prefer more 3-digit #rgb banks while keeping error safely below `errCap`!
      const score = err <= errCap ? (-shorts * 1e-3 + err) : (1 + err);
      if (score < bestScore) { bestScore = score; bestS = s; }
    }
  }
  const norm = baseNorm.map((v) => v * bestS);
  const uv = baseUv * bestS;
  const minSf = 4;
  // Compute exact decoded bank values so precomputed static `lw` matches `kBanks` (or `quantizeD65Spd`) to 0 white-point error!
  const encSpd = id === 'd65' ? quantizeD65Spd(norm) : norm.slice();
  if (id !== 'd65') {
    for (let k = 0; k < 11; k++) {
      const i0 = 3 * k;
      const vals = k < 10 ? [norm[i0], norm[i0 + 1], norm[i0 + 2]] : [norm[30], uv, 0];
      const hex = encodeStaticBankHex(vals, bankRgb4Tol(id, k), 0.005);
      const dec = hex ? hex.decoded : vals.map((v) => +v.toPrecision(minSf));
      if (k < 10) { encSpd[i0] = dec[0]; encSpd[i0 + 1] = dec[1]; encSpd[i0 + 2] = dec[2]; }
      else encSpd[30] = dec[0];
    }
  }
  // Exact 3-channel Bradford LMS white point matching `integrate31LmsDag` (or `scaleD65BankDag` for D65)
  const lw = [0, 1, 2].map((c) => SPECTRAL_31_WL.reduce((s, _, i) => s + CMF_B[i][c] * encSpd[i], 0));
  return { spd: norm, qSpd: encSpd, uv, minSf, lw };
}

// Shared guarded Planckian blackbody illuminant combinator:
//   u = 25693 / clamp(1500, kelvin, 25000) in [1.0277, 17.129]
//   ku = color(srgb-linear u exp(-u) 0 / 1)
//   S(nm) = (560/nm)^5 / max(1e-9, exp((560/nm - 1)*r) - g)   (and 1/max(1e-9, 1 - g) at 560 nm)
//   Bank 10 lane `g` carries guarded 365 nm Planck UV power in the same 560 nm normalization.
// Every denominator is guarded with max(1e-9, ...) -> 0 unproven div/log/sqrt/pow!
function buildPlanckBanksDag(d, kelvinIn) {
  const T = d.clamp(1500, kelvinIn, 25000);
  const u = d.div(d.num(25693, 5), T);
  const ku = d.lockF64(d.color('srgb-linear', [u, d.exp(d.neg(u)), 0], 1));
  const planckLane = (nm) => {
    if (nm === 560) return d.div(1, d.max(d.num(1e-9), d.sub(1, d.ch('g'))));
    const a = d.num((560 / nm) ** 5, 2);
    const b = d.num(560 / nm - 1, 2);
    return d.div(a, d.max(d.num(1e-9), d.sub(d.exp(d.mul(b, d.ch('r'))), d.ch('g'))));
  };
  const banks = Array.from({ length: 11 }, (_, k) => {
    const i0 = 3 * k;
    const lanes = k < 10
      ? [0, 1, 2].map((j) => planckLane(SPECTRAL_31_WL[i0 + j]))
      : [planckLane(700), planckLane(365), d.num(0)];
    return d.rel(ku, 'srgb-linear', lanes, 1);
  });
  return { u, ku, banks };
}

// Shared illuminant dispatcher combinator:
//   - Works natively in Chrome (@function + class) via `select` style()
//   - Works in JS static fold (`evalDag`) via `select` style()
//   - Falls back cleanly in WebKit/Firefox via `not-if` supports-select + `--gamut--s31-k<k>` input hook
//     driven by `@container style(--gamut-illuminant: ...)` and `.illuminant-*` rules!
function buildIlluminantCombinator(d) {
  const kelvinIn = d.input('--gamut-kelvin', { kind: 'num', defaultVal: 6500, range: [-Infinity, Infinity] });
  const planck = buildPlanckBanksDag(d, kelvinIn);
  const staticData = Object.fromEntries(STATIC_ILL_ALL.map((id) => [id, normalizedStaticIll(id)]));
  const nonD65Ids = STATIC_ILL_ALL.filter((id) => id !== 'd65');

  const kBanks = Array.from({ length: 11 }, (_, k) => {
    const d65 = staticData.d65;
    // On default D65, only banks [0,1,2,10] are read (.spectral-fluoresce); lrD65 & lwD65 read 0 kBanks!
    const d65Node = (k <= 2 || k === 10)
      ? staticBankNode(d, d65.spd, k, d65.minSf, bankRgb4Tol('d65', k), d65.uv)
      : d.raw('#fff', { kind: 'color', jsEval: () => ({ space: 'srgb-linear', coords: [1, 1, 1], alpha: 1 }) });
    return d.select([
      ...nonD65Ids.map((id) => {
        const s = staticData[id];
        return {
          cond: { kind: 'style', prop: '--gamut-illuminant', value: id },
          value: staticBankNode(d, s.spd, k, s.minSf, bankRgb4Tol(id, k), s.uv),
        };
      }),
      { cond: { kind: 'style', prop: '--gamut-illuminant', value: 'kelvin' }, value: planck.banks[k] },
    ], d65Node);
  });

  return { kBanks, staticData, planck, nonD65Ids };
}

// Block-sparse exact-D65 31-band RGB reflectance basis combinator:
//   8 of 11 banks share 3 pure-channel nodes (bb, bg, br); only transition banks [2,3,6] carry weights.
function buildBasisBanksDag(d, rgbColor) {
  const bb = d.rel(rgbColor, 'srgb-linear', ['b', 'b', 'b'].map((c) => d.clamp(0, d.ch(c), 1)), 1);
  const bg = d.rel(rgbColor, 'srgb-linear', ['g', 'g', 'g'].map((c) => d.clamp(0, d.ch(c), 1)), 1);
  const br = d.rel(rgbColor, 'srgb-linear', ['r', 'r', 'r'].map((c) => d.clamp(0, d.ch(c), 1)), 1);

  const freeBanks = new Map();
  const chans = ['r', 'g', 'b'];
  for (const k of BASIS_FREE_BANKS) {
    const i0 = 3 * k;
    const lanes = [0, 1, 2].map((j) => {
      const idx = i0 + j;
      const b = [SPECTRAL_31_BASIS[0][idx], SPECTRAL_31_BASIS[1][idx], SPECTRAL_31_BASIS[2][idx]];
      const w = b.map((v) => (Math.abs(v) < 1e-4 ? 0 : +v.toPrecision(4)));
      const mc = w[0] >= w[1] && w[0] >= w[2] ? 0 : w[1] >= w[2] ? 1 : 2;
      w[mc] = +(1 - w[(mc + 1) % 3] - w[(mc + 2) % 3]).toPrecision(4);
      const terms = [];
      for (let c = 0; c < 3; c++) {
        if (w[c] <= 0) continue;
        terms.push(w[c] === 1 ? d.ch(chans[c]) : d.mul(d.num(w[c], 4), d.ch(chans[c])));
      }
      return d.clamp(0, d.add(...terms), 1);
    });
    freeBanks.set(k, d.rel(rgbColor, 'srgb-linear', lanes, 1));
  }

  return Array.from({ length: 11 }, (_, k) => {
    if (k < 2) return bb;
    if (k === 4 || k === 5) return bg;
    if (k >= 7) return br;
    return freeBanks.get(k);
  });
}

// Sparse 4-bank exact D65 metameric null-space shift combinator
function buildMetamerShiftDag(d, mCol, k) {
  const i0 = 3 * k;
  const nLanes = k < 10 ? 3 : 1;
  const chans = ['r', 'g', 'b'];
  const lanes = [];
  for (let j = 0; j < nLanes; j++) {
    const idx = i0 + j;
    const terms = [];
    for (let m = 0; m < 3; m++) {
      const v = SPECTRAL_31_METAMERS[m][idx];
      if (Math.abs(v) < 1e-3) continue;
      terms.push(d.mul(d.num(v, Math.abs(v) >= 0.2 ? 3 : 2), d.ch(chans[m])));
    }
    lanes.push(terms.length ? d.add(...terms) : d.num(0));
  }
  while (lanes.length < 3) lanes.push(d.num(0));
  return d.rel(mCol, 'srgb-linear', lanes, 1);
}

// Format a compact hex/color literal for static pigment/illuminant CSS rules
function encodeBankHexCss(vals, rgb4Tol = 0.005, minSf = 4) {
  const hex = encodeStaticBankHex(vals, rgb4Tol, 0.005);
  if (hex) return hex.css;
  const f = (x) => (Math.abs(x) < 1e-10 ? '0' : String(+x.toPrecision(minSf)).replace(/^(-?)0\./, '$1.'));
  return `color(srgb-linear ${f(vals[0])} ${f(vals[1])} ${f(vals[2])})`;
}

// ---------------------------------------------------------------------------
// 2. Part 1: `spectral-31` Typed DAG
// ---------------------------------------------------------------------------
function buildSpectral31Part() {
  const d = new Dag('spectral-31');

  // Primary input chain: --gamut-substrate -> --gamut-pigment-1 -> --gamut-in -> #808080
  const rawIn = d.input('--gamut-in', { kind: 'color', defaultVal: '#808080', noneSafe: false, symbolic: true });
  const pig1In = d.input('--gamut-pigment-1', { kind: 'color', fallback: rawIn, noneSafe: false, symbolic: true });
  const subIn = d.input('--gamut-substrate', { kind: 'color', fallback: pig1In, noneSafe: false, symbolic: true });
  const inSafe = d.guardNoneHue(subIn, { preserveAlpha: false, preserveHdr: false });
  const inLin = d.pin(d.rel(inSafe, 'srgb-linear', ['r', 'g', 'b'], 1), { name: 'in', reason: 'spectral-input-barrier' });

  // Secondary input chain for KM mixing & two-flux glazing (emitted once via .spectral-km,.spectral-glaze modifier)
  const pig2In = d.input('--gamut-pigment-2', { kind: 'color', defaultVal: '#2f42c5', noneSafe: true, symbolic: false });
  const glazeIn = d.input('--gamut-glaze', { kind: 'color', fallback: pig2In, noneSafe: true, symbolic: false });
  const in2Lin = d.rel(glazeIn, 'srgb-linear', ['r', 'g', 'b'], 1);
  const in2Ref = d.input('--gamut--s31-in2', { kind: 'color', noneSafe: true, symbolic: false });

  // Metamer null-space amplitudes (--gamut-metamer-1 / legacy --gamut-metamer, -2, -3)
  const mLegacy = d.input('--gamut-metamer', { kind: 'num', defaultVal: 0, range: [-10, 10] });
  const m1 = d.input('--gamut-metamer-1', { kind: 'num', fallback: mLegacy, range: [-10, 10] });
  const m2 = d.input('--gamut-metamer-2', { kind: 'num', defaultVal: 0, range: [-10, 10] });
  const m3 = d.input('--gamut-metamer-3', { kind: 'num', defaultVal: 0, range: [-10, 10] });
  const mCol = d.color('srgb-linear', [m1, m2, m3], 1);

  // Shared 31-band illuminant & block-sparse basis combinators
  const { kBanks, staticData, planck, nonD65Ids } = buildIlluminantCombinator(d);
  const nonD65All = [...nonD65Ids, 'kelvin'];
  // Leave bb/bg/br unpinned so .spectral-km pays 0 registered <color> barrier cost for unused flat basis banks.
  const basis1 = buildBasisBanksDag(d, inLin);
  const basis2Raw = buildBasisBanksDag(d, in2Ref);
  const v2Name = (k) => (k < 2 ? 'vb' : k === 4 || k === 5 ? 'vg' : k >= 7 ? 'vr' : `v${k}`);
  const basis2 = Array.from({ length: 11 }, (_, k) =>
    d.input(`--gamut--s31-${v2Name(k)}`, { kind: 'color', noneSafe: true, symbolic: false }),
  );

  // Sparse 4-bank metamerized reflectance + user custom --gamut-s0..s10 + mode hook --gamut--s31-r0..r10
  const rSrcBanks = Array.from({ length: 11 }, (_, k) => {
    const base = METAMER_SET.has(k)
      ? d.rel(d.mix('srgb-linear', basis1[k], buildMetamerShiftDag(d, mCol, k)), 'srgb-linear', [
          d.clamp(0, d.mul(2, d.ch('r')), 1),
          d.clamp(0, d.mul(2, d.ch('g')), 1),
          d.clamp(0, d.mul(2, d.ch('b')), 1),
        ], 1)
      : basis1[k];
    return d.input(`--gamut-s${k}`, { kind: 'color', fallback: base, noneSafe: true, symbolic: true });
  });
  const rEffBanks = Array.from({ length: 11 }, (_, k) =>
    d.input(`--gamut--s31-r${k}`, { kind: 'color', fallback: rSrcBanks[k], noneSafe: true, symbolic: true }),
  );

  // Default D65 fuses SPD scaling directly into CMF quadrature (11 rel() instead of 22 rel(), 0 log/exp/powf);
  // non-D65 illuminants select the single hoisted LAZY unregistered `lrGen` (mulPosBandsDag + integrate31LmsDag).
  const lrD65 = sum11Dag(d, rEffBanks.map((b, k) => cmfD65BankDag(d, b, k, staticData.d65.qSpd)));
  const fluxBanks = Array.from({ length: 11 }, (_, k) => mulPosBandsDag(d, rEffBanks[k], kBanks[k]));
  const lrGen = integrate31LmsDag(d, fluxBanks);
  const lrSel = d.select(
    nonD65All.map((id) => ({ cond: { kind: 'style', prop: '--gamut-illuminant', value: id }, value: lrGen })),
    lrD65,
  );
  // `lr` has fan-out 1 on every codepath; leave unpinned to save a registered <color> barrier on every element.
  const lr = lrSel;

  // Precomputed 3-channel LMS white point for ALL static illuminants (0 cmfBankDag, 0 sum11, 0 powf!);
  // only continuous `--gamut-kelvin` integrates `kBanks` at runtime.
  const lwStaticNode = (id) => d.color('srgb-linear', staticData[id].lw.map((v) => d.num(v, 5)), 1);
  const lwKelvin = integrate31LmsDag(d, kBanks);
  const lwSel = d.select([
    ...nonD65Ids.map((id) => ({ cond: { kind: 'style', prop: '--gamut-illuminant', value: id }, value: lwStaticNode(id) })),
    { cond: { kind: 'style', prop: '--gamut-illuminant', value: 'kelvin' }, value: lwKelvin },
  ], lwStaticNode('d65'));
  const lw = lwSel;

  // Mode hook --gamut--s31-lms (used by .spectral-glaze, .spectral-thin-film, .spectral-fluoresce)
  const lmsEff = d.pin(
    d.input('--gamut--s31-lms', { kind: 'color', fallback: lr, noneSafe: true, symbolic: true }),
    { name: 'lmso', reason: 'spectral-lms-barrier' },
  );

  // Bradford diagonal cone adaptation gain: (L_D65 / L_w, M_D65 / M_w, S_D65 / S_w)
  const gnBrad = d.rel(lw, 'srgb-linear', [
    d.div(d.num(LMS_D65[0], 5), d.max(d.num(1e-9), d.ch('r'))),
    d.div(d.num(LMS_D65[1], 5), d.max(d.num(1e-9), d.ch('g'))),
    d.div(d.num(LMS_D65[2], 5), d.max(d.num(1e-9), d.ch('b'))),
  ], 1);
  // Mode hook --gamut--s31-gn (overridden by .spectral-camera for unadapted 1/Y_w gain)
  const gnEff = d.pin(
    d.input('--gamut--s31-gn', { kind: 'color', fallback: gnBrad, noneSafe: true, symbolic: false }),
    { name: 'gno', reason: 'spectral-gain-barrier' },
  );

  // Final LMS * gain -> sRGB-linear (factor of 2 from mulHalfDag fused directly into 2*LMS_TO_SRGB -> 1 fewer hop!)
  const out = d.mat3(mulHalfDag(d, lmsEff, gnEff, 'srgb-linear'), LMS_TO_SRGB_2, { space: 'srgb-linear', alpha: 1, minSf: 5 });
  // Direct D65 output fuses constant D65 Bradford gain (LMS_D65 / lw_d65) into LMS_TO_SRGB,
  // skipping mulHalfDag (3 color-mix + 3 rel + 6 squarings) + gnBrad + gnEff + lmso barrier.
  const gnD65 = [0, 1, 2].map((c) => LMS_D65[c] / staticData.d65.lw[c]);
  const LMS_D65_TO_SRGB = LMS_TO_SRGB.map((row) => row.map((v, c) => v * gnD65[c]));
  const lmsDirectIn = d.input('--gamut--s31-lms', { kind: 'color', fallback: lr, noneSafe: true, symbolic: true });
  const d65OutDirect = d.mat3(lmsDirectIn, LMS_D65_TO_SRGB, { space: 'srgb-linear', alpha: 1, minSf: 5 });
  d.output('--gamut-out', out);

  // ---- Modifiers authored directly as typed DAG nodes (all verified by verifyIntervals!) ----
  const modifierNodes = [];

  // 1. .spectral-camera: unadapted uniform 1 / max(1e-9, Y_w) gain
  const ywExpr = dotChDag(d, BRAD_INV_Y, ['r', 'g', 'b'], 3);
  const invYw = d.div(1, d.max(d.num(1e-9), ywExpr));
  const camGn = d.rel(lw, 'srgb-linear', [invYw, invYw, invYw], 1);
  d.addModifier('.spectral-camera', [{ name: '--gamut--s31-gn', node: camGn }]);
  modifierNodes.push(camGn);

  // Shared secondary-input upsampling for .spectral-km and .spectral-glaze (6 locals instead of 22 copies!)
  const bank2ModDecls = [
    { name: '--gamut--s31-in2', node: in2Lin },
    { name: '--gamut--s31-vb', node: basis2Raw[0] },
    { name: '--gamut--s31-vg', node: basis2Raw[4] },
    { name: '--gamut--s31-vr', node: basis2Raw[7] },
    ...BASIS_FREE_BANKS.map((k) => ({ name: `--gamut--s31-v${k}`, node: basis2Raw[k] })),
  ];
  d.addModifier('.spectral-km, .spectral-glaze', bank2ModDecls);
  modifierNodes.push(...bank2ModDecls.map((x) => x.node));

  // 2. .spectral-km: 31-band opaque Kubelka-Munk pigment mixing (K/S linear blend -> R_inf)
  const w1 = d.max(0, d.input('--gamut-weight-1', { kind: 'num', defaultVal: 1, range: [-Infinity, Infinity] }));
  const w2 = d.max(0, d.input('--gamut-weight-2', { kind: 'num', defaultVal: 1, range: [-Infinity, Infinity] }));
  const kmMixDefault = d.div(w2, d.max(d.num(1e-9), d.add(w1, w2)));
  const kmW = d.clamp(0, d.input('--gamut-mix', { kind: 'num', fallback: kmMixDefault, range: [-Infinity, Infinity] }), 1);
  const kmWRef = d.input('--gamut--s31-w', { kind: 'num', range: [0, 1] });
  const kmKsCh = (c) => d.add(d.div(1, d.max(1e-4, d.ch(c))), d.ch(c));
  const kmRfCh = (c) => {
    // Mix G = 2*(1 + K/S) = 1/R + R directly (0 multiplies in toKs). Recover R = 2 / (G + sqrt(G^2 - 4)).
    const g = d.max(2, d.ch(c));
    return d.div(2, d.add(g, d.sqrt(d.max(0, d.sub(d.mul(d.ch(c), d.ch(c)), 4)))));
  };
  // The flat red, green and blue ranges of the RGB basis use the same
  // reflectance per band. Mix all three flat values once. A measured spectrum
  // supplied on either input still selects that bank's own two-pigment mix.
  const km = (one, two) => {
    const toKs = src => d.rel(src, 'srgb-linear', ['r', 'g', 'b'].map(kmKsCh), 1);
    const mixed = d.mix('srgb-linear', toKs(one), toKs(two), { pB: kmWRef });
    return d.rel(mixed, 'srgb-linear', ['r', 'g', 'b'].map(kmRfCh), 1);
  };
  const rgbName = '--gamut--s31-p10';
  const mixedRgb = km(inLin, in2Ref);
  const rgb = d.input(rgbName, { kind: 'color', noneSafe: true, symbolic: false });
  const kmDecls = [{ name: '--gamut--s31-w', node: kmW }, { name: rgbName, node: mixedRgb }];
  for (let k = 0; k < 11; k++) {
    const first = '--gamut-s' + k, second = '--gamut-p2-s' + k;
    const read = (name, fallback) => d.input(name, { kind: 'color', fallback, noneSafe: true, symbolic: true });
    let node;
    if (!BASIS_FREE_BANKS.includes(k)) {
      const lane = k < 2 ? 'b' : k < 6 ? 'g' : 'r';
      const flat = d.rel(rgb, 'srgb-linear', [lane, lane, lane], 1);
      // The second pigment alone enables the first pigment's flat fallback.
      // If both are absent, var() selects the already mixed RGB bank below.
      const provided = d.input(second, { kind: 'color', noneSafe: true, symbolic: true });
      const fallback = d.mix('srgb-linear', basis1[k], provided, { pB: 0 });
      const gated = km(read(first, fallback), read(second, basis2[k]));
      const name = '--gamut--s31-koverride' + k;
      kmDecls.push({ name, node: gated });
      node = read(name, flat);
    } else {
      node = km(read(first, basis1[k]), read(second, basis2[k]));
    }
    kmDecls.push({ name: '--gamut--s31-r' + k, node });
  }
  // Exact 2-bank D65 integral for .spectral-km when no custom spectrum is supplied:
  // All 28 flat bands (pure R/G/B) fold into `kmFlatSrgb` (reading `rgb = km(inLin, in2Ref)`), and the
  // 3 transition wavelengths `SPECTRAL_31_TRANS_IDX = [7, 10, 18]` (470, 500, 580 nm) pack into ONE single
  // 3-channel KM mix `mixedTrans = km(trans1, trans2)` -> `kmTransSrgb`, combined via ONE 2-arg color-mix()!
  // Uses exact unquantized D65 SPD so 2-bank KM matches 31-band CIE 1931 D65 to < 0.01/255!
  const d65Exact = staticData.d65.spd;
  const exactD65Lw = [0, 1, 2].map((c) => SPECTRAL_31_WL.reduce((s, _, i) => s + CMF_B[i][c] * d65Exact[i], 0));
  const gnD65Exact = [0, 1, 2].map((c) => LMS_D65[c] / exactD65Lw[c]);
  const LMS_D65_EXACT_TO_SRGB = LMS_TO_SRGB.map((row) => row.map((v, c) => v * gnD65Exact[c]));
  const transSet = new Set(SPECTRAL_31_TRANS_IDX);
  const flatBandWeights = (pred) => [0, 1, 2].map((c) => {
    let s = 0;
    for (let i = 0; i < 31; i++) {
      if (!transSet.has(i) && pred(i)) s += CMF_B[i][c] * d65Exact[i];
    }
    return 2 * s;
  });
  const flatR = flatBandWeights((i) => i >= 20);
  const flatG = flatBandWeights((i) => i >= 9 && i < 20);
  const flatB = flatBandWeights((i) => i < 9);
  const flatLmsMat = [0, 1, 2].map((c) => [flatR[c], flatG[c], flatB[c]]);
  const flatSrgbMat = mm(LMS_D65_EXACT_TO_SRGB, flatLmsMat);
  const kmFlatSrgb = d.rel(
    rgb,
    'srgb-linear',
    [0, 1, 2].map((c) => dotChDag(d, flatSrgbMat[c], ['r', 'g', 'b'], 4, true)),
    1,
  );
  const buildTransTriple = (src) => {
    const chans = ['r', 'g', 'b'];
    const lanes = SPECTRAL_31_TRANS_IDX.map((idx) => {
      const b = [SPECTRAL_31_BASIS[0][idx], SPECTRAL_31_BASIS[1][idx], SPECTRAL_31_BASIS[2][idx]];
      const w = b.map((v) => (Math.abs(v) < 1e-4 ? 0 : +v.toPrecision(4)));
      const mc = w[0] >= w[1] && w[0] >= w[2] ? 0 : w[1] >= w[2] ? 1 : 2;
      w[mc] = +(1 - w[(mc + 1) % 3] - w[(mc + 2) % 3]).toPrecision(4);
      const terms = [];
      for (let c = 0; c < 3; c++) {
        if (w[c] <= 0) continue;
        terms.push(w[c] === 1 ? d.ch(chans[c]) : d.mul(d.num(w[c], 4), d.ch(chans[c])));
      }
      return d.clamp(0, d.add(...terms), 1);
    });
    return d.rel(src, 'srgb-linear', lanes, 1);
  };
  const mixedTrans = km(buildTransTriple(inLin), buildTransTriple(in2Ref));
  const transLmsMat = [0, 1, 2].map((c) => SPECTRAL_31_TRANS_IDX.map((idx) => 2 * CMF_B[idx][c] * d65Exact[idx]));
  const transSrgbMat = mm(LMS_D65_EXACT_TO_SRGB, transLmsMat);
  const kmTransSrgb = d.rel(
    mixedTrans,
    'srgb-linear',
    [0, 1, 2].map((c) => dotChDag(d, transSrgbMat[c], ['r', 'g', 'b'], 4, true)),
    1,
  );
  const kmFastD65 = d.mix('srgb-linear', kmFlatSrgb, kmTransSrgb);
  modifierNodes.push(...kmDecls.map(x => x.node), kmFastD65);
  d.addModifier('.spectral-km', kmDecls);

  // 3. .spectral-glaze: 31-band Kubelka (1948) two-flux translucent glazing
  //    (--gamut--s31-g<k> is already clamped to [0.0005, 0.9995]; minimal max() guards prove 0 unproven div/log!)
  const thickNode = d.max(0, d.input('--gamut-thickness', { kind: 'num', defaultVal: 0.5, range: [-Infinity, Infinity] }));
  const thick = d.input('--gamut--s31-th', { kind: 'num', range: [0, Infinity] });
  const glazeTCh = (c) => {
    const ch = d.ch(c);
    return d.clamp(0, d.mul(thick, d.sub(d.div(1, d.max(1e-3, ch)), ch)), 25);
  };
  const glazePCh = (c) => {
    const ch = d.ch(c);
    const m2 = d.mul(ch, ch);
    return d.mul(ch, d.sub(1, d.div(d.sub(1, m2), d.max(1e-9, d.sub(d.exp(glazeTCh(c)), m2)))));
  };
  const glazeGTCh = (c) => {
    const ch = d.ch(c);
    const m2 = d.mul(ch, ch);
    const t = glazeTCh(c);
    const frac = d.div(d.sub(1, m2), d.max(1e-9, d.sub(d.exp(t), m2)));
    return d.add(d.mul(2, d.log(d.max(1e-9, frac))), t);
  };
  const glazeDecls = [{ name: '--gamut--s31-th', node: thickNode }];
  modifierNodes.push(thickNode);
  for (let k = 0; k < 11; k++) {
    const g2 = d.input(`--gamut-p2-s${k}`, { kind: 'color', fallback: basis2[k], noneSafe: true, symbolic: false });
    const gIn = d.input(`--gamut-g${k}`, { kind: 'color', fallback: g2, noneSafe: true, symbolic: false });
    const gCl = d.rel(gIn, 'srgb-linear', ['r', 'g', 'b'].map((c) => d.clamp(1e-3, d.ch(c), 0.999)), 1);
    const gRef = d.input(`--gamut--s31-gz${k}`, { kind: 'color', noneSafe: true, symbolic: false });
    const pNode = d.rel(gRef, 'srgb-linear', ['r', 'g', 'b'].map(glazePCh), 1);
    const pRef = d.input(`--gamut--s31-p${k}`, { kind: 'color', noneSafe: true, symbolic: false });
    const subB = d.input(`--gamut-s${k}`, { kind: 'color', fallback: basis1[k], noneSafe: true, symbolic: true });
    const invG = d.rel(subB, 'srgb-linear', ['r', 'g', 'b'].map((c) => d.div(1, d.clamp(1e-3, d.ch(c), 1))), 1);
    const negP = d.rel(pRef, 'srgb-linear', ['r', 'g', 'b'].map((c) => d.neg(d.ch(c))), 1);
    const dHalf = d.mix('srgb-linear', invG, negP);
    const ld = d.rel(dHalf, 'srgb-linear', ['r', 'g', 'b'].map((c) => d.neg(d.log(d.max(1e-9, d.mul(2, d.ch(c)))))), 1);
    const gt = d.rel(gRef, 'srgb-linear', ['r', 'g', 'b'].map(glazeGTCh), 1);
    const t2OverD = d.rel(d.mix('srgb-linear', gt, ld), 'srgb-linear', ['r', 'g', 'b'].map((c) => d.exp(d.mul(2, d.ch(c)))), 1);
    const rHalf = d.mix('srgb-linear', pRef, t2OverD);
    glazeDecls.push({ name: `--gamut--s31-gz${k}`, node: gCl });
    glazeDecls.push({ name: `--gamut--s31-p${k}`, node: pNode });
    glazeDecls.push({ name: `--gamut--s31-r${k}`, node: rHalf });
    modifierNodes.push(gCl, pNode, rHalf);
  }
  const glazeLms = d.rel(lr, 'srgb-linear', ['r', 'g', 'b'].map((c) => d.mul(2, d.ch(c))), 1);
  glazeDecls.push({ name: '--gamut--s31-lms', node: glazeLms });
  modifierNodes.push(glazeLms);
  d.addModifier('.spectral-glaze', glazeDecls);

  // 4. .spectral-thin-film: 31-band exact Airy/Fresnel s+p interference (linearity: R = 1 - T -> lms = (lw - lr)*gain)
  const filmIor = d.clamp(1.01, d.input('--gamut-film-ior', { kind: 'num', defaultVal: 1.333, range: [-Infinity, Infinity] }), 4);
  const subIor = d.clamp(1, d.input('--gamut-substrate-ior', { kind: 'num', defaultVal: 1, range: [-Infinity, Infinity] }), 4);
  const n1sNode = d.mul(filmIor, filmIor);
  const n2sNode = d.mul(subIor, subIor);
  const n1s = d.input('--gamut--tf-n1', { kind: 'num', range: [1.02, 16] });
  const n2s = d.input('--gamut--tf-n2', { kind: 'num', range: [1, 16] });
  const angleRad = d.mul(d.clamp(0, d.input('--gamut-angle', { kind: 'num', defaultVal: 0, range: [-Infinity, Infinity] }), 85), d.num(Math.PI / 180, 3));
  const filmNm = d.max(0, d.input('--gamut-film-nm', { kind: 'num', defaultVal: 250, range: [-Infinity, Infinity] }));
  const filmGain = d.mul(2, d.max(0, d.input('--gamut-film-gain', { kind: 'num', defaultVal: 1, range: [-Infinity, Infinity] })));

  const sinTh = d.sin(angleRad);
  const sin2Th = d.mul(sinTh, sinTh);
  const tfC = d.color('srgb-linear', [
    d.cos(angleRad),
    d.sqrt(d.max(1e-9, d.sub(n1s, sin2Th))),
    d.sqrt(d.max(1e-9, d.sub(n2s, sin2Th))),
  ], 1);
  const tfCRef = d.input('--gamut--tf-c', { kind: 'color', noneSafe: true, symbolic: false });
  const opd10 = d.mul(d.num(0.4 * Math.PI, 4), filmNm, d.ch('g'));
  const toAiryParams = (r01, r12) => {
    const rr = d.rel(tfCRef, 'srgb-linear', [r01, r12, opd10], 1);
    const r2 = d.mul(d.ch('r'), d.ch('r'));
    const g2 = d.mul(d.ch('g'), d.ch('g'));
    const den = d.max(1e-9, d.add(1, d.mul(r2, g2)));
    return d.rel(rr, 'srgb-linear', [
      d.div(d.mul(d.sub(1, r2), d.sub(1, g2)), den),
      d.div(d.mul(2, d.ch('r'), d.ch('g')), den),
      d.ch('b'),
    ], 1);
  };
  const tfP0 = toAiryParams(
    d.div(d.sub(d.ch('r'), d.ch('g')), d.max(1e-9, d.add(d.ch('r'), d.ch('g')))),
    d.div(d.sub(d.ch('g'), d.ch('b')), d.max(1e-9, d.add(d.ch('g'), d.ch('b')))),
  );
  const tfP1 = toAiryParams(
    d.div(d.sub(d.mul(n1s, d.ch('r')), d.ch('g')), d.max(1e-9, d.add(d.mul(n1s, d.ch('r')), d.ch('g')))),
    d.div(d.sub(d.mul(n2s, d.ch('g')), d.mul(n1s, d.ch('b'))), d.max(1e-9, d.add(d.mul(n2s, d.ch('g')), d.mul(n1s, d.ch('b'))))),
  );
  const tfP0Ref = d.input('--gamut--s31-p0', { kind: 'color', noneSafe: true, symbolic: false });
  const tfP1Ref = d.input('--gamut--s31-p1', { kind: 'color', noneSafe: true, symbolic: false });
  const airyCh = (nm) => d.div(d.ch('r'), d.max(1e-9, d.add(1, d.mul(d.ch('g'), d.cos(d.div(d.ch('b'), d.num(nm / 10, 4)))))));
  const tfDecls = [
    { name: '--gamut--tf-n1', node: n1sNode },
    { name: '--gamut--tf-n2', node: n2sNode },
    { name: '--gamut--tf-c', node: tfC },
    { name: '--gamut--s31-p0', node: tfP0 },
    { name: '--gamut--s31-p1', node: tfP1 },
  ];
  modifierNodes.push(n1sNode, n2sNode, tfC, tfP0, tfP1);
  for (let k = 0; k < 11; k++) {
    const i0 = 3 * k;
    const lanes = k < 10
      ? [airyCh(SPECTRAL_31_WL[i0]), airyCh(SPECTRAL_31_WL[i0 + 1]), airyCh(SPECTRAL_31_WL[i0 + 2])]
      : [airyCh(700), d.num(0), d.num(0)];
    const tBank = d.mix('srgb-linear', d.rel(tfP0Ref, 'srgb-linear', lanes, 1), d.rel(tfP1Ref, 'srgb-linear', lanes, 1));
    tfDecls.push({ name: `--gamut--s31-r${k}`, node: tBank });
    modifierNodes.push(tBank);
  }
  const negLr = d.rel(lr, 'srgb-linear', ['r', 'g', 'b'].map((c) => d.neg(d.ch(c))), 1);
  const tfLms = d.rel(d.mix('srgb-linear', lw, negLr), 'srgb-linear', ['r', 'g', 'b'].map((c) => d.mul(d.ch(c), filmGain)), 1);
  tfDecls.push({ name: '--gamut--s31-lms', node: tfLms });
  modifierNodes.push(tfLms);
  d.addModifier('.spectral-thin-film', tfDecls);

  // 5. .spectral-fluoresce: 31-band Stokes-shift UV/violet fluorescence & optical brighteners
  const exNm = d.input('--gamut-ex-nm', { kind: 'num', defaultVal: 395, range: [-Infinity, Infinity] });
  const exBw = d.clamp(10, d.input('--gamut-ex-bw', { kind: 'num', defaultVal: 35, range: [-Infinity, Infinity] }), 120);
  const emNm = d.input('--gamut-em-nm', { kind: 'num', defaultVal: 525, range: [-Infinity, Infinity] });
  const emBw = d.clamp(10, d.input('--gamut-em-bw', { kind: 'num', defaultVal: 28, range: [-Infinity, Infinity] }), 120);
  const qy = d.clamp(0, d.input('--gamut-quantum-yield', { kind: 'num', defaultVal: 0.85, range: [-Infinity, Infinity] }), 3);

  const flX = d.rel(
    d.color('srgb-linear', [exNm, exBw, 0], 1),
    'srgb-linear',
    [d.div(d.sub(400, d.ch('r')), d.max(10, d.ch('g'))), d.div(10, d.max(10, d.ch('g'))), d.div(d.sub(365, d.ch('r')), d.max(10, d.ch('g')))],
    1,
  );
  const flM = d.rel(
    d.color('srgb-linear', [emNm, emBw, 0], 1),
    'srgb-linear',
    [d.div(d.sub(400, d.ch('r')), d.max(10, d.ch('g'))), d.div(10, d.max(10, d.ch('g'))), 0],
    1,
  );
  const flXRef = d.input('--gamut--fl-x', { kind: 'color', noneSafe: true, symbolic: false });
  const flMRef = d.input('--gamut--fl-m', { kind: 'color', noneSafe: true, symbolic: false });
  const zLane = (i) => (i === 0 ? d.ch('r') : i === 1 ? d.add(d.ch('r'), d.ch('g')) : d.add(d.ch('r'), d.mul(i, d.ch('g'))));
  const exBank = (k) => {
    const i0 = 3 * k;
    const zCol = d.rel(flXRef, 'srgb-linear', [zLane(i0), zLane(i0 + 1), zLane(i0 + 2)], 1);
    const lgG = d.rel(zCol, 'srgb-linear', ['r', 'g', 'b'].map((c) => d.mul(-0.5, d.ch(c), d.ch(c))), 1);
    const lgK = d.rel(kBanks[k], 'srgb-linear', ['r', 'g', 'b'].map((c) => d.log(d.max(d.num(1e-12), d.ch(c)))), 1);
    return d.rel(d.mix('srgb-linear', lgG, lgK), 'srgb-linear', ['r', 'g', 'b'].map((c) => d.exp(d.mul(2, d.ch(c)))), 1);
  };
  const lgUvG = d.rel(flXRef, 'srgb-linear', [d.mul(-0.5, d.ch('b'), d.ch('b')), 0, 0], 1);
  const lgUvK = d.rel(kBanks[10], 'srgb-linear', [d.log(d.max(d.num(1e-12), d.ch('g'))), 0, 0], 1);
  const uvCol = d.rel(d.mix('srgb-linear', lgUvG, lgUvK), 'srgb-linear', [d.mul(4, d.exp(d.mul(2, d.ch('r')))), 0, 0], 1);
  const exSum = d.mix('srgb-linear', d.mix('srgb-linear', uvCol, exBank(0)), d.mix('srgb-linear', exBank(1), exBank(2)));
  const exScale = d.rel(exSum, 'srgb-linear', [d.mul(2, qy, d.add(d.ch('r'), d.ch('g'), d.ch('b'))), 0, 0], 1);
  const flP0 = d.rel(exScale, 'srgb-linear', [d.ch('r'), d.ch('r'), d.ch('r')], 1);
  const emBanks = Array.from({ length: 11 }, (_, k) => {
    const i0 = 3 * k;
    const zCol = k < 10
      ? d.rel(flMRef, 'srgb-linear', [zLane(i0), zLane(i0 + 1), zLane(i0 + 2)], 1)
      : d.rel(flMRef, 'srgb-linear', [zLane(30), 0, 0], 1);
    return d.rel(zCol, 'srgb-linear', ['r', 'g', 'b'].map((c) => d.exp(d.mul(-0.5, d.ch(c), d.ch(c)))), 1);
  });
  const flP1 = integrate31LmsDag(d, emBanks);
  const flP0Ref = d.input('--gamut--s31-p0', { kind: 'color', noneSafe: true, symbolic: false });
  const flP1Ref = d.input('--gamut--s31-p1', { kind: 'color', noneSafe: true, symbolic: false });
  const flEmLms = mulHalfDag(d, flP1Ref, flP0Ref, 'srgb-linear');
  const flLms = d.rel(d.mix('srgb-linear', lr, flEmLms), 'srgb-linear', ['r', 'g', 'b'].map((c) => d.mul(2, d.ch(c))), 1);
  d.addModifier('.spectral-fluoresce', [
    { name: '--gamut--fl-x', node: flX },
    { name: '--gamut--fl-m', node: flM },
    { name: '--gamut--s31-p0', node: flP0 },
    { name: '--gamut--s31-p1', node: flP1 },
    { name: '--gamut--s31-lms', node: flLms },
  ]);
  modifierNodes.push(flX, flM, flP0, flP1, flLms);

  // 6. Presets (.pigment-*, .pigment2-*, .metamer-olive-a, .metamer-olive-b) & .illuminant-* rules
  const baseSel = '.spectral-31, .metamer, .spectral-km, .spectral-glaze, .spectral-thin-film, .spectral-fluoresce';
  const extraRules = [];

  // Measured artist pigment presets + classic metameric olive pair
  const bankDeclsStr = (curve, pfx, limit = 11) => Array.from({ length: limit }, (_, k) => {
    const i0 = 3 * k;
    const vals = k < 10 ? [curve[i0], curve[i0 + 1], curve[i0 + 2]] : [curve[30], 0, 0];
    return `${pfx}${k}: ${encodeBankHexCss(vals, (k === 0 || k >= 9) ? 0.04 : 0.015)};`;
  }).join(' ');
  for (const [id, curve] of Object.entries(SPECTRAL_31_PIGMENTS)) {
    if (id === 'mars-black') {
      extraRules.push(`.pigment-mars-black { --gamut-in: #333; --gamut-pigment-1: #333; --gamut-substrate: #333; }`);
      extraRules.push(`.pigment2-mars-black { --gamut-pigment-2: #333; --gamut-glaze: #333; }`);
    } else if (id === 'titanium-white') {
      const b0 = encodeBankHexCss([curve[0], curve[1], curve[2]], 0.004);
      extraRules.push(`.pigment-titanium-white { --gamut-in: #f9f9f9; --gamut-pigment-1: #f9f9f9; --gamut-substrate: #f9f9f9; --gamut-s0: ${b0}; }`);
      extraRules.push(`.pigment2-titanium-white { --gamut-pigment-2: #f9f9f9; --gamut-glaze: #f9f9f9; --gamut-p2-s0: ${b0}; }`);
    } else if (id === 'cadmium-yellow') {
      extraRules.push(`.pigment-cadmium-yellow { --gamut-in: #f4f4f4; --gamut-pigment-1: #f4f4f4; --gamut-substrate: #f4f4f4; ${bankDeclsStr(curve, '--gamut-s', 6)} }`);
      extraRules.push(`.pigment2-cadmium-yellow { --gamut-pigment-2: #f4f4f4; --gamut-glaze: #f4f4f4; ${bankDeclsStr(curve, '--gamut-p2-s', 6)} }`);
    } else if (id === 'alizarin' || id === 'ochre') {
      const base = id === 'alizarin' ? '#e8bcbc' : '#d4bcbc';
      extraRules.push(`.pigment-${id} { --gamut-in: ${base}; --gamut-pigment-1: ${base}; --gamut-substrate: ${base}; ${bankDeclsStr(curve, '--gamut-s', 8)} }`);
      extraRules.push(`.pigment2-${id} { --gamut-pigment-2: ${base}; --gamut-glaze: ${base}; ${bankDeclsStr(curve, '--gamut-p2-s', 8)} }`);
    } else {
      extraRules.push(`.pigment-${id} { ${bankDeclsStr(curve, '--gamut-s')} }`);
      extraRules.push(`.pigment2-${id} { ${bankDeclsStr(curve, '--gamut-p2-s')} }`);
    }
  }
  extraRules.push('.metamer-olive-a { --gamut-in: color(srgb-linear .22 .26 .14); --gamut-metamer-1: -1.15; }');
  extraRules.push('.metamer-olive-b { --gamut-in: color(srgb-linear .22 .26 .14); --gamut-metamer-1: 1.15; }');

  // Post-lowering illuminant modifier classes targeting the exact `styleSel` CSS vars (`--gamut--s31-st*`)
  // so `.illuminant-*` and `@container style(--gamut-illuminant: ...)` share one variable set with 0 double-var()
  // wrappers and byte-identical bodies (emitted AFTER `@container` so element class always overrides ancestor container).
  const sortDeclsStr = (pairs) => [...pairs].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([k, v]) => `${k}: ${v};`).join(' ');
  const postRules = (cls) => {
    const kVar = (k) => cls.varName.get(kBanks[k].id);
    const kuVar = cls.varName.get(planck.ku.id);
    const lwVar = cls.varName.get(lwSel.id);
    const lrSelVar = cls.varName.get(lrSel.id);
    const lrGenVar = cls.varName.get(lrGen.id);
    const kAndKuRef = (id) => {
      if (id === planck.ku.id && kuVar) return `var(${kuVar})`;
      const nm = cls.varName.get(id);
      return nm ? `var(${nm})` : null;
    };
    const opaqueSet = new Set();
    for (let i = 0; i < d.nodes.length; i++) {
      if (d.nodes[i].type.alpha === 'opaque') opaqueSet.add(i);
    }
    const fmtLwCss = (id) => {
      const f = (x) => (Math.abs(x) < 1e-10 ? '0' : String(+x.toPrecision(5)).replace(/^(-?)0\./, '$1.'));
      const v = staticData[id].lw;
      return `color(srgb-linear ${f(v[0])} ${f(v[1])} ${f(v[2])})`;
    };
    const d65OutCss = emitColorOrAny(d, d65OutDirect.id, kAndKuRef, { topExpr: true, opaqueBarriers: opaqueSet });
    const kmFastD65Css = emitColorOrAny(d, kmFastD65.id, kAndKuRef, { topExpr: true, opaqueBarriers: opaqueSet });
    const lmsoVar = cls.varName.get(lmsEff.id);
    const gnoVar = cls.varName.get(gnEff.id);
    const rules = [];
    for (const id of STATIC_ILL_ALL) {
      const { spd, uv, minSf } = staticData[id];
      const pairs = [];
      for (let k = 0; k < 11; k++) {
        if (id === 'd65' && k > 2 && k < 10) continue;
        const i0 = 3 * k;
        const vals = k < 10 ? [spd[i0], spd[i0 + 1], spd[i0 + 2]] : [spd[30], uv, 0];
        pairs.push([kVar(k), encodeBankHexCss(vals, bankRgb4Tol(id, k), minSf)]);
      }
      pairs.push([lwVar, fmtLwCss(id)]);
      if (id === 'd65') {
        pairs.push([lrSelVar, 'var(--gamut--s31-d65)']);
        pairs.push(['--gamut-out', d65OutCss]);
      } else {
        pairs.push([lrSelVar, `var(${lrGenVar})`]);
        pairs.push(['__NON_D65_OUT__', '1']);
      }
      rules.push(`.illuminant-${id} { ${sortDeclsStr(pairs)} }`);
    }
    const planckPairs = planck.banks.map((b, k) => [kVar(k), emitColorOrAny(d, b.id, kAndKuRef, { topExpr: true, opaqueBarriers: opaqueSet })]);
    planckPairs.push([lwVar, '__LW_KELVIN__']);
    planckPairs.push([lrSelVar, `var(${lrGenVar})`]);
    planckPairs.push(['__NON_D65_OUT__', '1']);
    rules.push(`.illuminant-kelvin { ${sortDeclsStr(planckPairs)} }`);
    // .spectral-km exact 2-bank direct-to-sRGB D65 fast path (emitted BEFORE non-D65 illuminant rules
    // so `@container style(--gamut-illuminant: ...)` / `.illuminant-*` / `.spectral-camera` / `.spectral-fluoresce`
    // cleanly override `--gamut-out`!).
    const kmFlatNames = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10].flatMap((k) => [`--gamut-s${k}`, `--gamut-p2-s${k}`]);
    const kmAnyExpr = kmFlatNames.reduceRight((acc, nm) => (acc ? `var(${nm}, ${acc})` : `var(${nm})`), '');
    const kmEarlyRules = [
      `.spectral-km { --gamut--s31-kma: ${kmAnyExpr}; --gamut--s31-kmf: color-mix(in srgb-linear, var(--gamut--s31-kma) 0%, ${d65OutCss} 100%); --gamut--s31-km4: ${kmFastD65Css}; --gamut-out: var(--gamut--s31-kmf, var(--gamut--s31-km4)); }`,
      `${IF_SUPPORTS} {\n  .spectral-km { --gamut-out: if(style(--gamut--s31-kma): ${d65OutCss}; else: var(--gamut--s31-km4)); }\n}`,
    ];
    rules.push(`.spectral-fluoresce { --gamut-out: ${d65OutCss}; }`);
    rules.push('.spectral-camera { __NON_D65_OUT__: 1; }');
    return { rules, kmEarlyRules, lrSelVar, lwVar, lmsoVar, gnoVar, d65OutCss };
  };

  d.meta.modifierNodes = modifierNodes;
  d.meta.modeNodes = {
    camera: { gn: camGn.id },
    bank2: { decls: bank2ModDecls.map((x) => ({ name: x.name, id: x.node.id })) },
    km: { decls: kmDecls.map((x) => ({ name: x.name, id: x.node.id })) },
    glaze: { decls: glazeDecls.map((x) => ({ name: x.name, id: x.node.id })) },
    thinFilm: { decls: tfDecls.map((x) => ({ name: x.name, id: x.node.id })) },
    fluoresce: { decls: [
      { name: '--gamut--fl-x', id: flX.id },
      { name: '--gamut--fl-m', id: flM.id },
      { name: '--gamut--s31-p0', id: flP0.id },
      { name: '--gamut--s31-p1', id: flP1.id },
      { name: '--gamut--s31-lms', id: flLms.id },
    ] },
  };

  return {
    dag: d,
    scheduleOpts: { strictIntervals: true, strictSymbolic: true, maxBarriers: 7, fuse: false },
    clsOpts: {
      selector: baseSel,
      hueRegister: { name: '--gamut--res', source: 'var(--gamut-substrate, var(--gamut-pigment-1, var(--gamut-in, #808080)))' },
      prefix: '--gamut--s31-',
      styleSelectMode: 'container-only',
      publicRegisters: [
        { name: '--gamut-out', syntax: '<color>', inherits: true, initial: 'transparent' },
      ],
      extraRegisters: [
        { name: '--gamut--s31-in2', syntax: '<color>', inherits: false, initial: 'transparent' },
        ...Array.from({ length: 11 }, (_, k) => ({ name: `--gamut--s31-p${k}`, syntax: '<color>', inherits: false, initial: 'transparent' })),
      ],
      extraRules,
    },
    postRules,
    fnOpts: {
      fnName: '--gamut-spectral-31',
      args: ['--gamut-in', '--gamut-illuminant: d65', '--gamut-metamer-1 none', '--gamut-metamer-2 none', '--gamut-metamer-3 none'],
      fallback: 'var(--gamut-in, transparent)',
      outProp: '--gamut-out',
    },
    rawExtraFns: [
      [
        '@function --gamut-metamer(--gamut-in: initial, --gamut-metamer: initial, --gamut-illuminant: d65) returns <color> {',
        '  result: --gamut-spectral-31(var(--gamut-in, #808080), var(--gamut-illuminant, d65), var(--gamut-metamer, none));',
        '}',
      ].join('\n'),
    ],
  };
}

// ---------------------------------------------------------------------------
// 3. Part 2: `soft-proof` Typed DAG
// ---------------------------------------------------------------------------
function buildPressScalarsCombinator(d) {
  const mkScalar = (getter, sf = 3) => {
    const dflt = d.num(getter(PRESS_PROFILES.fogra39), sf);
    return d.select(
      PRESS_IDS.filter((id) => id !== 'fogra39').map((id) => ({
        cond: { kind: 'style', prop: '--gamut-press', value: id },
        value: d.num(getter(PRESS_PROFILES[id]), sf),
      })),
      dflt,
    );
  };
  return {
    ps: mkScalar((P) => 1 - P.lift, 3),
    pn: mkScalar((P) => P.n, 3),
    pt: mkScalar((P) => P.tvi, 3),
    pb: mkScalar((P) => P.bpLin, 2),
    pr: mkScalar((P) => P.paperLin[0] - 1, 3),
    pg: mkScalar((P) => P.paperLin[1] - 1, 3),
    po: mkScalar((P) => P.paperLin[2] - 1, 3),
    dt: mkScalar((P) => P.tac, 2),
  };
}

// The press forward and inverse must agree within 0.35 of a byte in all three engines.
function pressPolynomial(d, row, includeConstant, digits = 3) {
  const [a0, ac, am, ay, acm, acy, amy, acmy] = row;
  const n = (v) => d.num(v, digits);
  const r = d.ch('r'), g = d.ch('g'), b = d.ch('b');
  const gInR = Math.abs(acmy) < 1e-9 ? n(acm) : d.add(n(acm), d.mul(n(acmy), b));
  const rTerm = d.mul(r, d.add(n(ac), d.mul(g, gInR), Math.abs(acy) < 1e-9 ? d.num(0) : d.mul(n(acy), b)));
  const gTerm = d.mul(g, Math.abs(amy) < 1e-9 ? n(am) : d.add(n(am), d.mul(n(amy), b)));
  const bTerm = Math.abs(ay) < 1e-9 ? d.num(0) : d.mul(n(ay), b);
  return includeConstant ? d.add(n(a0), rTerm, gTerm, bTerm) : d.add(rTerm, gTerm, bTerm);
}

let softProofDefaults = Object.freeze({ stage1: true, secant: true, polarMetric: true });
// Lab only: the options buildSoftProofPart takes when a caller passes none (the bundle build passes none).
export function setSoftProofDefaults(opts = {}) { softProofDefaults = Object.freeze({ stage1: true, secant: true, polarMetric: true, ...opts }); }

export function buildSoftProofPart({ stage1 = softProofDefaults.stage1, secant = softProofDefaults.secant, polarMetric = softProofDefaults.polarMetric } = {}) {
  const d = new Dag('soft-proof');
  const F = PRESS_PROFILES.fogra39;
  const P = buildPressScalarsCombinator(d);

  const gcrIn = d.input('--gamut-gcr', { kind: 'num', defaultVal: 0.5, range: [-Infinity, Infinity] });
  const tacIn = d.input('--gamut-tac', { kind: 'num', fallback: P.dt, range: [-Infinity, Infinity] });
  const tacExpr = d.clamp(0.5, tacIn, 4);
  const bpcIn = d.input('--gamut-bpc', { kind: 'num', defaultVal: 0, range: [-Infinity, Infinity] });
  const paperSimIn = d.input('--gamut-paper-sim', { kind: 'num', defaultVal: 0, range: [-Infinity, Infinity] });

  const rawIn = d.input('--gamut-in', { kind: 'color', defaultVal: '#808080', noneSafe: false, symbolic: true });
  const inSafe = d.guardNoneHue(rawIn, { preserveAlpha: false, preserveHdr: false });

  // Press curve & polynomial helpers (all interval-proven: 0 unproven div/log/sqrt/pow!)
  const applyPn = (src) => d.rel(src, 'srgb-linear', ['r', 'g', 'b'].map((c) => d.pow(d.max(0, d.ch(c)), P.pn)), 1);
  const applyIn = (src) => d.rel(src, 'srgb-linear', ['r', 'g', 'b'].map((c) => d.pow(d.clamp(0, d.ch(c), 1), d.div(1, P.pn))), 1);
  // Rationalized inverse dot-gain (0 cancellation near 0, guarded sqrt(max(0, ...)), divisor >= 1 + pt >= 1.05!)
  // The source inks are already clamped to [0, 1], where the discriminant is (1 + pt)^2 - 4 pt c >= (1 - pt)^2.
  const tvOf = (c) => {
    const disc = d.max(0, d.add(1, d.mul(P.pt, d.sub(d.add(2, P.pt), d.mul(4, c)))));
    return d.div(d.mul(2, c), d.add(1, P.pt, d.sqrt(disc)));
  };
  const applyTv = (src, alpha = 1) => d.rel(src, 'srgb-linear', ['r', 'g', 'b'].map((c) => tvOf(d.ch(c))), alpha);
  const applyEf = (src, alpha = 1) => d.rel(src, 'srgb-linear', ['r', 'g', 'b'].map((c) =>
    d.mul(d.ch(c), d.sub(d.add(1, P.pt), d.mul(P.pt, d.ch(c)))),
  ), alpha);
  const applyPa = (src) => d.rel(src, 'srgb-linear', [
    d.mul(d.ch('r'), d.add(1, d.mul(paperSimIn, P.pr))),
    d.mul(d.ch('g'), d.add(1, d.mul(paperSimIn, P.pg))),
    d.mul(d.ch('b'), d.add(1, d.mul(paperSimIn, P.po))),
  ], 1);
  const applyBp = (src) => d.rel(src, 'srgb-linear', ['r', 'g', 'b'].map((c) =>
    d.add(d.ch(c), d.mul(bpcIn, P.pb, d.sub(1, d.ch(c)))),
  ), 1);

  const applyYn = (src, zeroK = false) => d.rel(src, 'srgb-linear', F.C0.map((row, i) => {
    const chromatic = pressPolynomial(d, row, false);
    const inks = zeroK ? chromatic : d.add(chromatic, d.mul(d.sub(d.mul(2, d.ch('alpha')), 1), pressPolynomial(d, F.D1[i], true)));
    return d.add(1, d.mul(P.ps, inks));
  }), 1);
  const applyMi = (src, alpha = null) => d.rel(src, 'srgb-linear', F.Minv.map((row) =>
    d.div(dotChDag(d, row, ['r', 'g', 'b'], 3, false), P.ps),
  ), alpha);

  const negRgb = (src) => d.rel(src, 'srgb-linear', ['r', 'g', 'b'].map((c) => d.neg(d.ch(c))), 1);
  const mul2Rgb = (src) => d.rel(src, 'srgb-linear', ['r', 'g', 'b'].map((c) => d.mul(2, d.ch(c))), 1);
  const clamp98 = (src) => d.rel(src, 'srgb-linear', ['r', 'g', 'b'].map((c) => d.clamp(0, d.ch(c), 0.98)), 1);
  const scaleRgb = (src, k) => d.rel(src, 'srgb-linear', ['r', 'g', 'b'].map((c) => d.mul(d.num(k, 4), d.ch(c))), 1);
  // Guarded division by alpha (sAl >= 0.045 >> 1e-6) -> 0 unproven div!
  const divByAlpha = (A, sAl, k = 2) => d.rel(
    d.mix('srgb-linear', A, sAl),
    'srgb-linear',
    ['r', 'g', 'b'].map((c) => d.div(d.mul(d.num(k, 4), d.ch(c)), d.max(1e-6, d.ch('alpha')))),
    1,
  );

  const kScaleNum = d.num(F.kScale, 2);
  const kMaxDivExpr = d.mul(P.ps, d.num(F.kMaxDiv, 2));
  const kToAl = (kCol) => d.rel(kCol, 'srgb-linear', [null, null, null], d.add(0.5, d.mul(0.5, d.ch('r'))));
  const kToSAl = (kCol) => d.rel(kCol, 'srgb-linear', [null, null, null], d.max(0.045, d.sub(1, d.mul(kScaleNum, d.ch('r')))));
  const evalYNSingle = (cmy, kAl, stripAlpha = true) => applyYn(
    d.mix('srgb-linear', stripAlpha ? d.rel(cmy, 'srgb-linear', ['r', 'g', 'b'], null) : cmy, kAl),
  );
  // L is held to 100 first: from a color lighter than white, `l` reads 105 in Chrome and 100 in WebKit and Firefox.
  // Scale only L by 0.1 so `l` stays centered around 50 (never hits [0, 100] clamps) while keeping a*, b* at full scale
  // (10x above WebKit's 0.002 powerless-chroma threshold for zero-trig lch() hue rotation!).
  const LAB_SCALE = [d.add(45, d.mul(0.1, d.min(100, 'l'))), d.ch('a'), d.ch('b')];
  const evalLab = (cmy, kAl, stripAlpha = true, outAlpha = 1) => d.rel(applyPn(evalYNSingle(cmy, kAl, stripAlpha)), 'lab', LAB_SCALE, outAlpha);

  // Native Lab centered arithmetic helpers (L centered at 50, a/b centered at 0)
  const negLab = (src) => d.rel(src, 'lab', [d.sub(100, d.ch('l')), d.neg(d.ch('a')), d.neg(d.ch('b'))], 1);

  // Input + BPC pinned directly in native Lab (`lT`): sRGB EOTF powf AND srgb-linear->lab cbrtf BOTH run ONCE!
  // Replaces both `in` and `nlT` barriers with ONE barrier (saving 1 Bank `o` @property slot while keeping toLab=7!):
  // `yT = applyIn(lT)` converts Lab->srgb-linear with 0 powf/0 cbrtf (bijection on all visible RGB/P3 colors).
  const lT = d.pin(d.rel(applyBp(inSafe), 'lab', ['l', 'a', 'b'], 1), { name: 'in', reason: 'fl5-in-lab-once' });
  const yT = d.pin(applyIn(lT), { name: 'y', reason: 'sp-target-yn' });
  const nYT = negRgb(yT);
  const nlT = negLab(lT);

  // Eigen-factored CIEDE2000 whitener W (Q = W^T W) packed in ONE LCh register W1 (0 atan2, 0 angle units!):
  // Exact identity: 88.5 + 112*cos(x) + 24.5*cos(2x) === (8 + 7*cos(x))^2 >= 1 (1 cos() instead of 2, 0 max()!).
  // Hop 1 (`m0`) computes 10/sC0, 10/sH0, h, and 0.94*(1 - 56900/(56900 + c^3))/hd2 ONCE (sC0/sH0/c^3 each 1x!);
  // Hop 2 (`m0b` -> `m1`) solves the 2x2 eigenproblem into lch(100*w1/w2, 100/(3*sqrt(lam2)), h + phiDeg / none);
  // Hop 3 mixes in 1/sL from lT to pin Wreg = lch(100*w1/w2, 100*wL/(3*w2), h + phiDeg / 1).
  const PI180 = Math.PI / 180;
  const sC0 = d.add(1, d.mul(0.02925, 'c'));
  const sH0 = d.add(1, d.mul(0.00975, 'c'));
  const hd = d.add(8, d.mul(7, d.cos(d.mul(d.num(PI180, 7), d.sub('h', 95)))));
  const hd2 = d.pow(hd, 2);
  const c3 = d.mul('c', 'c', 'c');
  const m0 = d.rel(lT, 'lch', [
    d.div(10, sC0),
    d.div(10, sH0),
    'h',
  ], d.clamp(0, d.div(d.mul(0.94, d.sub(1, d.div(56900, d.add(56900, c3)))), hd2), 1));
  const pC2_100 = d.mul('l', 'l');
  const pH2_100 = d.mul('c', 'c');
  const eigDiff100 = d.mul(0.5, d.sub(pH2_100, pC2_100));
  const halfPR100 = d.mul('l', 'c', 'alpha');
  const eigRad100 = d.hypot(eigDiff100, halfPR100);
  // Hop 2a (`m0b`) collapses 6 repeated hypot() calls to 2 and computes tan(phi) in [0, 1] once in alpha.
  const m0b = d.rel(m0, 'lch', [
    d.mul(0.5, d.add(pC2_100, pH2_100)),
    eigRad100,
    'h',
  ], d.clamp(0, d.div(halfPR100, d.max(1e-7, d.add(eigDiff100, eigRad100))), 1));
  const lam1_100 = d.max(1e-4, d.sub('l', 'c'));
  const lam2_100 = d.max(1e-4, d.add('l', 'c'));
  const phiDeg = d.div(d.mul(d.num(180 / Math.PI, 6), 'alpha', d.add(1, d.mul(0.202, 'alpha', 'alpha'))), d.max(1, d.add(1, d.mul(0.53, 'alpha', 'alpha'))));
  const m1 = d.rel(m0b, 'lch', [
    d.clamp(10, d.mul(100, d.sqrt(d.div(lam1_100, lam2_100))), 100),
    d.clamp(10, d.div(d.num(1000 / 3, 6), d.sqrt(lam2_100)), 100),
    d.mod(d.add('h', phiDeg), 180),
  ], null);
  const sLAl = d.rel(lT, 'lch', [null, null, null], d.div(1, d.add(1, d.mul(0.015, d.abs(d.sub('l', 50))))));
  const Wreg = d.pin(d.rel(d.mix('lch', m1, sLAl), 'lch', ['l', d.mul('c', 'alpha'), 'h'], 1), {
    name: 'W1',
    reason: 'ciede2000-whitener',
  });
  const thetaAl = d.rel(Wreg, 'lch', [null, null, null], d.mul(0.0055, 'h'));
  const wLAl = d.rel(Wreg, 'lab', [null, null, null], d.mul(0.01, d.hypot('a', 'b')));
  const w1Al = d.rel(Wreg, 'lab', [null, null, null], d.mul(0.01, 'l'));
  const w2AlAlarm = d.rel(d.rel(m0b, 'lch', [0, 0, 0], d.clamp(0.1, d.mul(0.1, d.sqrt(lam2_100)), 1)), 'lab', [null, null, null], 'alpha');

  // ---- Stage 1: Hyperbolic K-Bracket (xA:2, xB:2) + 2-Step YN Warm Start ----
  // Option `stage1` (on by default; null builds the Yule-Nielsen K bracket it replaced): ink-at-a-time solves. A channel of the press polynomial is affine in each ink, so
  // ink i comes exactly from channel i of the preconditioned target (row i of Minv over its diagonal) given the other two
  // inks and K: one relative color per solve, the target's lane swapped in by a none-lane mix, K riding in alpha as .5 + .5 K.
  // Two anchors (K = 0 and K_B) solved in a wide box give the K interval without log/exp; the final solves start from
  // the anchors' interpolation at the chosen K. `{ anchorSweeps, sweeps }` set the sweeps (three solves each).
  const inkSolveStage1 = ({ anchorSweeps = 2, sweeps = 1 } = {}) => {
    const LANES = ['r', 'g', 'b'], J = [1, 2, 3], OTH = [[1, 2], [0, 2], [0, 1]], PAIR = [[4, 5], [4, 6], [5, 6]];
    const START = 0.45, EPS = 0.01, BOX = [-0.5, 1.5], TOP = 0.98, SLOPE = 0.02;
    const isN = (v) => typeof v === 'number';
    const nn = (v) => (isN(v) ? d.num(v, 6) : v);
    const mulv = (x, y) => (isN(x) && isN(y) ? x * y : (isN(x) && Math.abs(x) < 1e-12) || (isN(y) && Math.abs(y) < 1e-12) ? 0 : d.mul(nn(x), nn(y)));
    const addv = (...t) => {
      const c = t.filter(isN).reduce((x, y) => x + y, 0), ns = t.filter((v) => !isN(v));
      return !ns.length ? c : Math.abs(c) < 1e-12 ? (ns.length === 1 ? ns[0] : d.add(...ns)) : d.add(nn(c), ...ns);
    };
    // The solves invert the polynomial the forward model writes (pressPolynomial: three figures a coefficient), through
    // one rounded W on both sides, so their fixed point is the forward model's; the mixed rows are written at six figures.
    const r3 = (C) => C.map((row) => row.map((v) => +v.toPrecision(3)));
    const W = F.Minv.map((r, i) => r.map((v) => +(v / r[i]).toPrecision(4)));
    const mixRows = (C, keep0) => W.map((w) => C[0].map((_, t) => (t || keep0 ? w[0] * C[0][t] + w[1] * C[1][t] + w[2] * C[2][t] : 0)));
    const C0w = mixRows(r3(F.C0), false), D1w = mixRows(r3(F.D1), true);
    // In alpha = .5 + .5 K the polynomial is E0 + alpha E1.
    const E0 = C0w.map((r, i) => r.map((v, t) => v - D1w[i][t])), E1 = D1w.map((r) => r.map((v) => 2 * v));
    const parts = (row, i, p, q) => ({
      B: addv(row[J[i]], mulv(p, addv(row[PAIR[i][0]], mulv(row[7], q))), mulv(row[PAIR[i][1]], q)),
      A: addv(row[0], mulv(p, addv(row[J[OTH[i][0]]], mulv(row[15 - PAIR[i][0] - PAIR[i][1]], q))), mulv(row[J[OTH[i][1]]], q)),
    });
    const solveInk = (i, p, q, withK, lo, hi) => {
      const c0 = parts(withK ? E0[i] : C0w[i], i, p, q), d1 = withK ? parts(E1[i], i, p, q) : { A: 0, B: 0 };
      const kScale = withK ? d.ch('alpha') : 0;
      const A = addv(c0.A, mulv(kScale, d1.A)), B = addv(c0.B, mulv(kScale, d1.B));
      return d.clamp(lo, d.div(d.sub(d.ch(LANES[i]), nn(A)), isN(B) ? nn(Math.min(-EPS, B)) : d.min(-EPS, B)), hi);
    };
    const uw = d.pin(d.rel(yT, 'srgb-linear', W.map((w) =>
      d.div(d.sub(dotChDag(d, w, LANES, 4, false), d.num(w[0] + w[1] + w[2], 6)), P.ps)), 1), { name: 'uw', reason: 'sp-target-rows' });
    const uwLane = (i, alpha) => d.rel(uw, 'srgb-linear', LANES.map((c, j) => (j === i ? c : null)), alpha);
    // col holds the target in lane 0 and inks (or the constant start) in the others; each solve leaves the next lane none.
    // On sweep 1 (`freshUw`), `col` starts directly from `uw` (holding all 3 target lanes!), so solves 0, 1, 2
    // read `uw[0], uw[1], uw[2]` in place with ZERO color-mix() and ZERO uwLane() reads!
    const diagMinv = F.Minv.map((r, i) => +r[i].toPrecision(5));
    const runSolves = (col, known, withK, count, lo, hi, freshUw = false, keepAlpha = false, order = [0, 1, 2], outAlpha = null) => {
      known = { ...known };
      const solved = new Set();
      for (let s = 0; s < count; s++) {
        const i = order[s % 3], next = order[(s + 1) % 3], last = s === count - 1, [pa, qa] = OTH[i];
        const argOf = (k) => (typeof known[k] === 'function' ? known[k]() : known[k] ?? d.ch(LANES[k]));
        const x = solveInk(i, argOf(pa), argOf(qa), withK, lo, hi);
        delete known[i];
        solved.add(i);
        const keepNextFromCol = freshUw && s < 2;
        col = d.rel(col, 'srgb-linear', LANES.map((c, j) => (
          j === i ? x
            : j === next && !last && !keepNextFromCol ? null
            : freshUw && s < 2 && !solved.has(j) ? c
            : known[j] !== undefined && typeof known[j] !== 'function' ? nn(known[j])
            : c
        )), last && outAlpha !== null ? outAlpha : (last && !keepAlpha) || !withK ? 1 : 'alpha');
        if (!last && !keepNextFromCol) col = d.mix('srgb-linear', col, uwLane(next, withK ? null : 1));
      }
      return col;
    };
    const flat = { 1: START, 2: START };
    // K_B's alpha is rounded to the three decimals Firefox keeps after a mix, so the anchor and its coordinate agree.
    const kBAl = d.rel(yT, 'srgb-linear', [null, null, null],
      d.round(d.clamp(0.54, d.sub(1, d.mul(0.5, d.max(d.ch('r'), d.ch('g'), d.ch('b')))), 0.94), 0.001));
    // K=0 anchor: 1 affine-seeded sweep [1,0,2] directly from `uw` (3 solves, 0 color-mix, 0 uwLane reads; ig=0.293/255!).
    // K_B anchor: 1 full sweep [0,1,2] (3 solves).
    const x0AffKnown = {
      0: () => d.mul(d.num(diagMinv[0], 5), d.ch('r')),
      2: () => d.mul(d.num(diagMinv[2], 5), d.ch('b')),
    };
    const x0 = d.pin(
      anchorSweeps === 2
        ? runSolves(uw, x0AffKnown, false, 3, ...BOX, true, false, [1, 0, 2])
        : runSolves(uw, flat, false, 3 * anchorSweeps, ...BOX, true),
      { name: 'xa2', reason: 'sp-anchor-k0' },
    );
    const xB = d.pin(runSolves(d.mix('srgb-linear', d.rel(uw, 'srgb-linear', LANES, null), kBAl), flat, true, anchorSweeps === 2 ? 3 : 3 * anchorSweeps, ...BOX, true), { name: 'xb2', reason: 'sp-anchor-kb' });

    // K interval: pair C and M together in one color-mix (x0.r, x0.g, xB.r / (xB.g + 1)/3) to save 2 color-mix() + 3 rel(),
    // then fold Y in one final mix. Red and green keep the running bounds.
    const pair01 = d.mix('srgb-linear',
      d.rel(x0, 'srgb-linear', ['r', 'g', null], null),
      d.rel(xB, 'srgb-linear', [null, null, 'r'], d.div(d.add(d.ch('g'), 1), 3)),
    );
    const dx0 = d.max(SLOPE, d.sub(d.ch('r'), d.ch('b')));
    const dx1 = d.max(SLOPE, d.add(d.sub(d.ch('g'), d.mul(3, d.ch('alpha'))), 1));
    const acc01 = d.rel(pair01, 'srgb-linear', [
      d.max(0, d.div(d.sub(d.ch('r'), 1), dx0), d.div(d.sub(d.ch('g'), 1), dx1)),
      d.min(d.div(d.ch('r'), dx0), d.div(d.ch('g'), dx1)),
      null,
    ], null);
    const pair2 = d.mix('srgb-linear',
      d.rel(x0, 'srgb-linear', [null, null, 'b'], null),
      d.rel(xB, 'srgb-linear', [null, null, null], d.div(d.add(d.ch('b'), 1), 3)),
    );
    const dx2 = d.max(SLOPE, d.add(d.sub(d.ch('b'), d.mul(3, d.ch('alpha'))), 1));
    const acc = d.rel(d.mix('srgb-linear', acc01, pair2), 'srgb-linear', [
      d.max(d.ch('r'), d.div(d.sub(d.ch('b'), 1), dx2)),
      d.min(d.ch('g'), d.div(d.ch('b'), dx2)),
      null,
    ], null);
    // blue: .85 K_B / (1 - .85 K_B), computed directly from yT (single rel hop instead of double color(from)).
    const kBExpr = d.round(d.clamp(0.54, d.sub(1, d.mul(0.5, d.max(d.ch('r'), d.ch('g'), d.ch('b')))), 0.94), 0.001);
    const sB1 = d.rel(yT, 'srgb-linear', [null, null, d.sub(d.div(1, d.sub(1.85, d.mul(1.7, kBExpr))), 1)], 1);
    const bound = (c) => d.clamp(0, d.div(d.sub(1, d.div(1, d.add(1, d.max(0, d.mul(d.ch('b'), d.ch(c)))))), 0.85), 1);
    const bounds = d.rel(d.mix('srgb-linear', acc, sB1), 'srgb-linear', [bound('r'), bound('g'), 'b'], 1);
    const gcrEff = d.clamp(0, d.add(gcrIn, d.mul(d.max(0, d.sub(3, tacExpr)), 0.45), d.mul(0.35, d.ch('r'))), 1);
    const ek = d.clamp(0, d.add(d.min(d.ch('g'), d.ch('r')), d.mul(d.add(0.04, d.mul(0.9, gcrEff)), d.max(0, d.sub(d.ch('g'), d.ch('r'))))), 1);
    // green: the interpolation weight t in [0, 2] between the anchors, kept as (t + 1) / 4 so it can ride in alpha.
    const k0 = d.pin(d.rel(d.rel(bounds, 'srgb-linear', [ek, 0, 'b'], 1), 'srgb-linear', [
      'r',
      d.clamp(0.25, d.add(0.25, d.div(d.mul(0.25, d.sub(d.div(1, d.sub(1, d.mul(0.85, d.clamp(0, 'r', 1)))), 1)), d.max(1e-4, d.ch('b')))), 0.75),
      0,
    ], 1), { name: 'k0', reason: 'sp-k-init' });
    const tAl = d.rel(k0, 'srgb-linear', [null, null, null], 'g');
    const part = (x, w) => d.rel(d.mix('srgb-linear', x, tAl), 'srgb-linear', [null, d.mul('g', w), d.mul('b', w)], null);
    const lerp = d.mix('srgb-linear', part(xB, d.sub(d.mul(16, d.ch('alpha')), 10)), part(x0, d.sub(12, d.mul(16, d.ch('alpha')))));
    const kAl0 = kToAl(k0);
    const start = d.mix('srgb-linear', lerp, d.mix('srgb-linear', uwLane(0, null), kAl0));
    const cmy0 = d.pin(runSolves(start, {}, true, 3 * sweeps, 0, TOP, false, true), { name: 'y2', reason: 'yn-y2' });
    return { cmy0, kAl0, k0, cmy0HasK: true };
  };
  const shippedStage1 = () => {
  const ynSolveAtK = (kCol, stepKs, doClamp, tag, pinSteps, xInit = null, zeroK = false) => {
    if (zeroK) {
      let cur = applyMi(d.rel(yT, 'srgb-linear', ['r', 'g', 'b'].map((c) => d.sub(d.ch(c), 1)), 1), 1);
      for (let i = 0; i < stepKs.length; i++) {
        const rH = d.mix('srgb-linear', applyYn(cur, true), nYT);
        const next = mul2Rgb(d.mix('srgb-linear', cur, scaleRgb(applyMi(rH, 1), stepKs[i])));
        cur = pinSteps.includes(i + 1) ? d.pin(next, { name: `${tag}${i + 1}`, reason: `yn-${tag}${i + 1}` }) : next;
      }
      return { cur, kAl: null };
    }
    const kAl = kToAl(kCol);
    const sAl = kToSAl(kCol);
    const wrap = (e) => (doClamp ? clamp98(e) : e);
    let cur = xInit;
    if (!cur) {
      const kShift = d.rel(kCol, 'srgb-linear', Array(3).fill(d.sub(d.mul(kMaxDivExpr, d.ch('r')), 1)), 1);
      const diff0 = d.mix('srgb-linear', yT, kShift);
      cur = wrap(divByAlpha(applyMi(diff0, null), sAl, 2));
    }
    for (let i = 0; i < stepKs.length; i++) {
      const rH = applyMi(d.mix('srgb-linear', evalYNSingle(cur, kAl), nYT), null);
      const next = wrap(mul2Rgb(d.mix('srgb-linear', cur, divByAlpha(rH, sAl, stepKs[i]))));
      cur = pinSteps.includes(i + 1) ? d.pin(next, { name: `${tag}${i + 1}`, reason: `yn-${tag}${i + 1}` }) : next;
    }
    return { cur, kAl };
  };

  const xA = ynSolveAtK(null, [-2, -2], false, 'xa', [2], null, true).cur;
  const kB = d.rel(yT, 'srgb-linear', [d.clamp(0.08, d.sub(1, d.max(d.ch('r'), d.ch('g'), d.ch('b'))), 0.88), 0, 0], 1);
  const xB = ynSolveAtK(kB, [-2, -2], false, 'xb', [1, 2]).cur;

  // Log-ratio hyperbolic K-bracket (guarded denominators -> 0 unproven div/log!)
  const kBCl = d.clamp(0, d.ch('r'), 0.95);
  const sB1Al = d.rel(kB, 'srgb-linear', [null, null, null], d.div(d.mul(0.21, kBCl), d.sub(1, d.mul(0.85, kBCl))));
  const lnDx = d.rel(d.mix('srgb-linear', xA, negRgb(xB)), 'srgb-linear', ['r', 'g', 'b'].map((c) => d.neg(d.log(d.max(1e-4, d.mul(2, d.ch(c)))))), 1);
  const lnSMin = d.mix('srgb-linear', d.rel(xA, 'srgb-linear', ['r', 'g', 'b'].map((c) => d.log(d.max(1e-8, d.sub(d.ch(c), 1)))), 1), lnDx);
  const lnSMax = d.mix('srgb-linear', d.rel(xA, 'srgb-linear', ['r', 'g', 'b'].map((c) => d.log(d.max(1e-8, d.ch(c)))), 1), lnDx);
  const rPack = d.rel(d.mix('srgb-linear',
    d.rel(lnSMin, 'srgb-linear', [d.exp(d.mul(2, d.max(d.ch('r'), d.ch('g'), d.ch('b')))), 0, 0], 1),
    d.rel(lnSMax, 'srgb-linear', [0, d.exp(d.mul(2, d.min(d.ch('r'), d.ch('g'), d.ch('b')))), 0], 1),
  ), 'srgb-linear', ['r', 'g', 'b'], null);
  const ekBounds = d.rel(d.mix('srgb-linear', rPack, sB1Al), 'srgb-linear', [
    d.clamp(0, d.mul(1.18, d.sub(1, d.div(1, d.add(1, d.mul(8, d.max(0, d.ch('r')), d.ch('alpha')))))), 1),
    d.clamp(0, d.mul(1.18, d.sub(1, d.div(1, d.add(1, d.mul(8, d.max(0, d.ch('g')), d.ch('alpha')))))), 1),
    0,
  ], 1);
  const gcrEff = d.clamp(0, d.add(gcrIn, d.mul(d.max(0, d.sub(3, tacExpr)), 0.45), d.mul(0.35, d.ch('r'))), 1);
  const k0 = d.pin(d.rel(ekBounds, 'srgb-linear', [
    d.clamp(0, d.add(d.min(d.ch('g'), d.ch('r')), d.mul(d.add(0.04, d.mul(0.9, gcrEff)), d.max(0, d.sub(d.ch('g'), d.ch('r'))))), 1),
    0,
    0,
  ], 1), { name: 'k0', reason: 'sp-k-init' });

  const hypRat = (c) => {
    const cl = d.clamp(0, d.ch(c), 1);
    return d.div(cl, d.sub(1, d.mul(0.85, cl)));
  };
  const tLerpPack = d.mix('srgb-linear', d.rel(k0, 'srgb-linear', [hypRat('r'), 0, 0], 1), d.rel(kB, 'srgb-linear', [0, hypRat('r'), 0], 1));
  const tLerpAl = d.rel(tLerpPack, 'srgb-linear', [null, null, null], d.clamp(0, d.div(d.mul(0.5, d.ch('r')), d.max(1e-4, d.ch('g'))), 1));
  const dxAB = d.rel(d.mix('srgb-linear', xB, negRgb(xA)), 'srgb-linear', ['r', 'g', 'b'], null);
  const xInit = clamp98(mul2Rgb(d.mix('srgb-linear', xA, d.rel(d.mix('srgb-linear', dxAB, tLerpAl), 'srgb-linear', ['r', 'g', 'b'].map((c) => d.mul(4, d.ch(c), d.ch('alpha'))), 1))));
  const ySolved = ynSolveAtK(k0, [-2.2, -2], true, 'y', [1, 2], xInit);
  return { cmy0: ySolved.cur, kAl0: ySolved.kAl, k0 };
  };
  const { cmy0, kAl0, k0, cmy0HasK = false } = stage1 ? inkSolveStage1(stage1 === true ? {} : stage1) : shippedStage1();

  // ---- Stage 2: Eigen-Whitened Native-Lab 2-Block Active-Set Secant Gauss-Newton (h = -0.22) ----
  // Carry wL once in nL0 / nlT10 alpha so every mix('lab', sh_noA, nL0) inherits alpha = wL for free (deletes 6 lch mixes + 6 wLAl reads!),
  // then 50/50 lch() hue rotation (no 1%/99% weight) + lch w1Al scale (no redundant Wreg LCH->Lab conversion!).
  // Pre-normalizing each Jacobian uA = wA / (||wA||^2 + 0.0242) via 1-eval alpha inverse turns every step into uA · wG!
  const whitenLab = (vLab, kScale = 0, hasWL = true) => {
    const vWithWL = hasWL ? vLab : d.mix('lab', d.rel(vLab, 'lab', ['l', 'a', 'b'], null), wLAl);
    const vL = d.rel(vWithWL, 'lab', [d.add(50, d.mul(30, d.sub('l', 50), 'alpha')), 'a', 'b'], null);
    const vRot = d.rel(d.mix('lch', vL, thetaAl), 'lch', ['l', 'c', d.sub('h', d.mul(d.num(1 / 0.0055, 6), 'alpha'))], null);
    const scaled = d.mix('lab', vRot, w1Al);
    const sa = d.mul('a', 'alpha');
    if (!kScale) return d.rel(scaled, 'lab', ['l', sa, 'b'], 1);
    // Fuse normJac hop 1 directly into the w1Al scale rel(): 0.0242 / den is in (0, 1] (zero clamp, zero max, 1 den eval!).
    // Bake step factor (0.3432 for C/M/Y, 0.44 for K) into kInv so all 7 stepCh calls drop their scalar multiplies!
    const dl = d.sub('l', 50);
    const den = d.add(d.pow(d.hypot(dl, sa, 'b'), 2), d.num(0.0242, 4));
    const withInv = d.rel(scaled, 'lab', ['l', sa, 'b'], d.div(d.num(0.0242, 4), den));
    const kInv = d.num(kScale / 0.0242, 5);
    return d.rel(withInv, 'lab', [
      d.add(50, d.mul(kInv, d.sub('l', 50), 'alpha')),
      d.mul(kInv, 'a', 'alpha'),
      d.mul(kInv, 'b', 'alpha'),
    ], 1);
  };
  const stepCh = (uA, wG, nwG, ch) => {
    // mix(uA, wG) = (uA + wG)/2; (||(uA+wG)/2||^2 - ||(uA-wG)/2||^2)/2 = 0.5 * (uA · wG).
    // Step factor (0.3432 for C/M/Y, 0.44 for K) is pre-baked into uA, so a + 0.5 is clamped directly with 0 multiplies!
    const norm = d.add(d.mul(d.sub('l', 50), d.sub('l', 50)), d.mul('a', 'a'), d.mul('b', 'b'));
    const plus = d.rel(d.mix('lab', uA, wG), 'lab', [50, norm, 0], 1);
    const minus = d.rel(d.mix('lab', uA, nwG), 'lab', [50, d.neg(norm), 0], 1);
    const lo = ch === 3 ? 0.05 : 0.15, hi = ch === 3 ? 0.95 : 0.85;
    const al = d.rel(d.mix('lab', plus, minus), 'lab', [50, 0, 0], d.clamp(lo, d.add(0.5, d.ch('a')), hi));
    const v = d.sub(d.ch('alpha'), 0.5);
    if (ch === 0) return d.rel(al, 'srgb-linear', [v, null, null], 1);
    if (ch === 1) return d.rel(al, 'srgb-linear', [null, v, null], 1);
    if (ch === 2) return d.rel(al, 'srgb-linear', [null, null, v], 1);
    return d.rel(al, 'srgb-linear', [v, 0, 0], 1);
  };

  // Block 1
  // Option `secant` (on by default; one more register, so only with `stage1`): the polynomial is affine in each ink and
  // in K, so the four shifted evaluations of the secant Jacobian are the registered Yule-Nielsen value at the start plus
  // one derivative row each, in place of four more whole polynomials. Same numbers as the shifted evaluations.
  // cmy0 already carries kAl0 in alpha when stage1 runs (deleting 4 at0 color-mix() + 8 rel() across Jacobian shifts);
  // yn0 keeps exact at0 (kAl0 from k0.r) so Firefox 2-decimal registered alpha never perturbs L0.
  const at0 = d.mix('srgb-linear', d.rel(cmy0, 'srgb-linear', ['r', 'g', 'b'], null), kAl0);
  const jacSrc = cmy0HasK ? cmy0 : at0;
  const yn0 = secant ? d.pin(applyYn(at0), { name: 'yn0', reason: 'sp-yn0' }) : null;
  const dPoly = (row, j) => {
    const n = (v) => d.num(v, 4), [pa, qa] = [[1, 2], [0, 2], [0, 1]][j], [u, v] = [[4, 5], [4, 6], [5, 6]][j], p = d.ch('rgb'[pa]), q = d.ch('rgb'[qa]);
    const inP = Math.abs(row[7]) < 1e-9 ? n(row[u]) : d.add(n(row[u]), d.mul(n(row[7]), q));
    return Math.abs(row[v]) < 1e-9 ? d.add(n(row[j + 1]), d.mul(p, inP)) : d.add(n(row[j + 1]), d.mul(p, inP), d.mul(n(row[v]), q));
  };
  // Carry press lift `ps` once in the color-mix weight (50% / 50%*ps -> alpha = 0.5*(1+ps), exact 2 decimals for all presses:
  // 1.00 / 0.93 / 0.85) instead of multiplying all 12 polynomial rows by ps (-12 var(--ps), -12 mul, -250 B raw!).
  const shiftedLab = (rows) => d.rel(
    d.rel(
      d.mix('srgb-linear', yn0, d.rel(jacSrc, 'srgb-linear', rows, 1), { pA: 0.5, pB: d.mul(0.5, P.ps) }),
      'srgb-linear',
      ['r', 'g', 'b'].map((c) => d.pow(d.max(0, d.mul(2, d.ch(c), d.ch('alpha'))), P.pn)),
      1,
    ),
    'lab',
    LAB_SCALE,
    null,
  );
  // The step of -0.22 is in the coefficients, and C0 + (2 alpha - 1) D1 is C0 - D1 + alpha 2 D1.
  const fig3 = (row, k) => row.map((v) => k * Number(v.toPrecision(3)));
  const inkShift = (j) => shiftedLab(F.C0.map((row, i) => {
    const c0 = fig3(row, -0.22), d1 = fig3(F.D1[i], -0.22);
    return d.add(dPoly(c0.map((v, m) => v - d1[m]), j), d.mul(d.ch('alpha'), dPoly(d1.map((v) => 2 * v), j)));
  }));
  const NLAB_SCALE = [d.sub(55, d.mul(0.1, 'l')), d.neg('a'), d.neg('b')];
  const nL0 = d.pin(
    d.mix('lab', d.rel(secant ? applyPn(yn0) : applyPn(evalYNSingle(cmy0, kAl0)), 'lab', NLAB_SCALE, null), wLAl),
    { name: 'l0', reason: 'sp-L0' },
  );
  const nlT10 = d.mix('lab', d.rel(lT, 'lab', [d.sub(55, d.mul(0.1, d.ch('l'))), d.neg('a'), d.neg('b')], null), wLAl);
  const nD0 = d.mix('lab', nL0, d.rel(lT, 'lab', [d.add(45, d.mul(0.1, d.ch('l'))), 'a', 'b'], null));
  const nG0 = d.pin(whitenLab(nD0), { name: 'd0k', reason: 'sp-grad0' });
  const g0 = negLab(nG0);

  const d1c = d.pin(whitenLab(d.mix('lab', secant ? inkShift(0) : evalLab(d.rel(cmy0, 'srgb-linear', [d.sub(d.ch('r'), 0.22), 'g', 'b'], null), kAl0, false, null), nL0), 0.3432), { name: 'd1c', reason: 'sp-jac-c' });
  const d1m = d.pin(whitenLab(d.mix('lab', secant ? inkShift(1) : evalLab(d.rel(cmy0, 'srgb-linear', ['r', d.sub(d.ch('g'), 0.22), 'b'], null), kAl0, false, null), nL0), 0.3432), { name: 'd1m', reason: 'sp-jac-m' });
  const d1y = d.pin(whitenLab(d.mix('lab', secant ? inkShift(2) : evalLab(d.rel(cmy0, 'srgb-linear', ['r', 'g', d.sub(d.ch('b'), 0.22)], null), kAl0, false, null), nL0), 0.3432), { name: 'd1y', reason: 'sp-jac-y' });

  const kAlM = d.rel(k0, 'srgb-linear', [null, null, null], d.add(0.39, d.mul(0.5, d.ch('r'))));
  const Ak = d.pin(whitenLab(d.mix('lab', secant ? shiftedLab(F.D1.map((row) => pressPolynomial(d, fig3(row, -0.22), true, 4))) : evalLab(cmy0, kAlM, true, null), nL0), 0.44), { name: 'ak', reason: 'sp-Ak' });
  const k1 = d.pin(d.rel(d.mix('srgb-linear', k0, stepCh(Ak, g0, nG0, 3)), 'srgb-linear', [d.clamp(0, d.mul(2, d.ch('r')), 1), 0, 0], 1), { name: 'c0k', reason: 'sp-k1' });
  const kAl1 = kToAl(k1);

  const st1 = d.mix('srgb-linear', d.mix('srgb-linear', stepCh(d1c, g0, nG0, 0), stepCh(d1m, g0, nG0, 1)), stepCh(d1y, g0, nG0, 2));
  const cmy0Opaque = cmy0HasK ? d.rel(cmy0, 'srgb-linear', ['r', 'g', 'b'], 1) : cmy0;
  const cmy1 = d.pin(d.rel(d.mix('srgb-linear', cmy0Opaque, st1), 'srgb-linear', ['r', 'g', 'b'].map((c) => d.clamp(0, d.mul(2, d.ch(c)), 1)), 1), { name: 'c1m', reason: 'sp-cmy1' });

  // Block 2 (fuses d2 + whitened g2 into ONE barrier — deletes d2 barrier!)
  const g2 = d.pin(whitenLab(d.mix('lab', evalLab(cmy1, kAl1, true, null), nlT10)), { name: 'd20', reason: 'sp-grad2' });
  const nG2 = negLab(g2);
  const st2 = d.mix('srgb-linear', d.mix('srgb-linear', stepCh(d1c, g2, nG2, 0), stepCh(d1m, g2, nG2, 1)), stepCh(d1y, g2, nG2, 2));
  const cmy2 = d.rel(d.mix('srgb-linear', cmy1, st2), 'srgb-linear', ['r', 'g', 'b'].map((c) => d.clamp(0, d.mul(2, d.ch(c)), 1)), 1);

  // ---- Final Rationalized TVI Inverse, Exact Single-Reference TAC Enforcement & Reconstruction ----
  const cmyNomRaw = applyTv(cmy2, null);
  const kNom = d.rel(k1, 'srgb-linear', [tvOf(d.ch('r')), 0, 0], 1);
  // Firefox rounds mixed alpha to .001 (Q77). Floor its allowance before
  // the mix so multiplying back by four cannot add .002 of extra ink.
  const allowance = d.div(d.sub(tacExpr, tvOf(d.ch('r'))), 4);
  // A step smaller than the spacing of representable color components
  // leaves the other engines' allowance unchanged at color precision.
  const grid = d.input('--gamut--sp-grid', { kind: 'num', defaultVal: 1e-20, range: [1e-20, .001] });
  const tacRemAl = d.rel(k1, 'srgb-linear', [null, null, null], d.roundDown(allowance, grid));
  const cmyFinalNom = d.pin(d.rel(
    d.mix('srgb-linear', cmyNomRaw, tacRemAl),
    'srgb-linear',
    ['r', 'g', 'b'].map((c) => d.mul(d.ch(c), d.min(1, d.div(d.mul(4, d.ch('alpha')), d.max(1e-6, d.add(d.ch('r'), d.ch('g'), d.ch('b'))))))),
    1,
  ), { name: 'cnm', reason: 'sp-cmy-nom' });

  const cmyFinalEff = applyEf(cmyFinalNom, null);
  const finalLin = applyPn(evalYNSingle(cmyFinalEff, kAl1, false));
  const finalPaper = applyPa(finalLin);
  const cmykKExpr = d.mix('srgb-linear',
    d.rel(kNom, 'srgb-linear', [d.mul(2, d.ch('r')), d.mul(2, d.ch('r')), 0], 1),
    d.rel(cmyFinalNom, 'srgb-linear', [0, d.mul(2, d.add(d.ch('r'), d.ch('g'), d.ch('b'))), 0], 1),
  );

  d.output('--gamut-out', finalPaper);
  d.output('--gamut-cmyk-cmy', cmyFinalNom);
  d.output('--gamut-cmyk-k', cmykKExpr);

  // ---- Modifiers authored directly as typed DAG nodes (all verified by verifyIntervals!) ----
  const modifierNodes = [];

  // 1. .soft-proof-alarm & .soft-proof-heatmap (live press DeltaE00 + OOG warning + heatmap)
  const dLabAl = d.rel(d.mix('lab', d.rel(finalLin, 'lab', ['l', 'a', 'b'], 1), nlT), 'lab', [d.add(50, d.mul(0.1, d.sub('l', 50))), 'a', 'b'], 1);
  const dLabAlRef = d.input('--gamut--sp-ad', { kind: 'color', noneSafe: true, symbolic: false });
  const wAl = whitenLab(dLabAlRef, 0, false);
  const deLab = d.rel(
    d.mix('lab', d.rel(wAl, 'lab', ['l', 'a', 'b'], null), w2AlAlarm),
    'lab',
    [50, 0, 0],
    d.clamp(0, d.mul(0.01, 'alpha', d.hypot(d.sub('l', 50), 'a', 'b')), 1),
  );
  const deNode = d.rel(deLab, 'srgb-linear', [d.mul(200, d.ch('alpha')), 0, 0], 1);
  const deRef = d.input('--gamut-press-de', { kind: 'color', noneSafe: true, symbolic: false });

  const thr = d.input('--gamut-alarm-threshold', { kind: 'num', defaultVal: 1.5, range: [-Infinity, Infinity] });
  const alScale = d.max(0.5, d.input('--gamut-alarm-scale', { kind: 'num', defaultVal: 15, range: [-Infinity, Infinity] }));
  const alarmColor = d.input('--gamut-alarm-color', { kind: 'color', defaultVal: '#ff00cc', noneSafe: true, symbolic: false });
  const outRef = d.input('--gamut-out', { kind: 'color', noneSafe: true, symbolic: false });
  const cmyOutRef = d.input('--gamut-cmyk-cmy', { kind: 'color', noneSafe: true, symbolic: false });
  const kOutRef = d.input('--gamut-cmyk-k', { kind: 'color', noneSafe: true, symbolic: false });
  const alarmAl = d.rel(deRef, 'srgb-linear', [null, null, null], d.clamp(0, d.div(d.sub(d.ch('r'), thr), alScale), 1));
  const mulAl = (A, sAl) => d.rel(d.mix('srgb-linear', d.rel(A, 'srgb-linear', ['r', 'g', 'b'], null), sAl), 'srgb-linear', ['r', 'g', 'b'].map((c) => d.mul(d.ch(c), d.ch('alpha'))), 1);
  const diffHalf = d.mix('srgb-linear', alarmColor, negRgb(outRef));
  const alarmOut = mul2Rgb(d.mix('srgb-linear', outRef, mulAl(mul2Rgb(diffHalf), alarmAl)));

  const heatOut = d.rel(deRef, 'srgb-linear', [
    d.clamp(0.01, d.div(d.sub(d.ch('r'), 6), 8), 1),
    d.clamp(0.01, d.min(d.div(d.sub(d.ch('r'), 1), 5), d.div(d.sub(18, d.ch('r')), 8)), 0.9),
    d.clamp(0.01, d.max(d.mul(0.08, d.sub(1, d.div(d.ch('r'), 4))), d.max(d.sub(1, d.div(d.abs(d.sub(d.ch('r'), 3)), 4)), d.div(d.sub(d.ch('r'), 16), 8))), 1),
  ], 1);

  d.addModifier('.soft-proof-alarm, .soft-proof-heatmap', [
    { name: '--gamut--sp-ad', node: dLabAl },
    { name: '--gamut-press-de', node: deNode },
  ]);
  d.addModifier('.soft-proof-alarm', [{ name: '--gamut-press-oog', node: alarmOut }]);
  d.addModifier('.soft-proof-heatmap', [{ name: '--gamut-press-heatmap', node: heatOut }]);
  modifierNodes.push(dLabAl, deNode, alarmOut, heatOut);

  // 2. CMYK separation plate previews (.cmyk-plate-c/m/y/k)
  const plateC = d.rel(cmyOutRef, 'srgb-linear', [d.sub(1, d.ch('r')), d.sub(1, d.mul(0.66, d.ch('r'))), d.sub(1, d.mul(0.23, d.ch('r')))], 1);
  const plateM = d.rel(cmyOutRef, 'srgb-linear', [d.sub(1, d.mul(0.21, d.ch('g'))), d.sub(1, d.ch('g')), d.sub(1, d.mul(0.79, d.ch('g')))], 1);
  const plateY = d.rel(cmyOutRef, 'srgb-linear', [1, d.sub(1, d.mul(0.15, d.ch('b'))), d.sub(1, d.ch('b'))], 1);
  const plateK = d.rel(kOutRef, 'srgb-linear', [d.sub(1, d.mul(0.98, d.ch('r'))), d.sub(1, d.mul(0.98, d.ch('r'))), d.sub(1, d.mul(0.98, d.ch('r')))], 1);
  d.addModifier('.cmyk-plate-c', [{ name: '--gamut-plate', node: plateC }]);
  d.addModifier('.cmyk-plate-m', [{ name: '--gamut-plate', node: plateM }]);
  d.addModifier('.cmyk-plate-y', [{ name: '--gamut-plate', node: plateY }]);
  d.addModifier('.cmyk-plate-k', [{ name: '--gamut-plate', node: plateK }]);
  modifierNodes.push(plateC, plateM, plateY, plateK);

  // 3. .soft-proof-ecg: 5th-ink Extended-Gamut spot overprint & automatic 5th-ink separation
  const ecgDefaultSpot = d.input('--gamut--sp-esi', { kind: 'color', defaultVal: '#ff7000', noneSafe: true, symbolic: false });
  const spotColor = d.input('--gamut-spot-color', { kind: 'color', fallback: ecgDefaultSpot, noneSafe: true, symbolic: false });
  const baseYN = applyIn(finalLin);
  const baseYNRef = d.input('--gamut--sp-eby', { kind: 'color', noneSafe: true, symbolic: false });
  const nBaseYN = negRgb(baseYNRef);
  const spotYN = applyIn(spotColor);
  const overYN = mulVecDag(d, spotYN, d.rel(baseYNRef, 'srgb-linear', ['r', 'g', 'b'].map((c) => d.add(d.mul(0.85, d.ch(c)), 0.15)), 1), 'srgb-linear');
  const dSub = mul2Rgb(d.mix('srgb-linear', spotYN, nBaseYN));
  const dSubRef = d.input('--gamut--sp-eds', { kind: 'color', noneSafe: true, symbolic: false });
  const resYN = d.mix('srgb-linear', yT, nBaseYN);
  const numDot = d.rel(mulHalfDag(d, resYN, dSubRef, 'srgb-linear'), 'srgb-linear', [d.mul(8, d.add(d.ch('r'), d.ch('g'), d.ch('b'))), 0, 0], 1);
  const denDot = d.rel(dSubRef, 'srgb-linear', [0, d.mul(2, d.add(d.mul(d.ch('r'), d.ch('r')), d.mul(d.ch('g'), d.ch('g')), d.mul(d.ch('b'), d.ch('b')))), 0], 1);
  const sMaxEff = applyEf(d.rel(kOutRef, 'srgb-linear', [d.clamp(0, d.sub(tacExpr, d.ch('g')), 1), 0, 0], 1));
  const projPack = d.mix('srgb-linear', numDot, d.mix('srgb-linear', denDot, d.rel(sMaxEff, 'srgb-linear', [0, 0, d.mul(4, d.ch('r'))], 1)));
  const sCur = d.rel(projPack, 'srgb-linear', [d.clamp(0, d.div(d.ch('r'), d.max(1e-4, d.ch('g'))), d.ch('b')), 0, 0], 1);

  const spotManIn = d.input('--gamut-spot', { kind: 'num', defaultVal: -1, range: [-Infinity, Infinity] });
  const sManCol = applyEf(d.color('srgb-linear', [d.clamp(0, spotManIn, 1), 0, 0], 1));
  const sFlag = d.max(0, d.sign(d.add(spotManIn, 0.0001)));
  const dChoice = mul2Rgb(d.mix('srgb-linear', d.mix('srgb-linear', overYN, spotYN, { pA: sFlag }), nBaseYN));
  const sChoice = d.mix('srgb-linear', sManCol, sCur, { pA: sFlag });
  const sChoiceRef = d.input('--gamut--sp-esc', { kind: 'color', noneSafe: true, symbolic: false });
  const ecgLin = applyPn(mul2Rgb(d.mix('srgb-linear', baseYNRef, mulAl(dChoice, d.rel(sChoiceRef, 'srgb-linear', [null, null, null], 'r')))));
  const ecgPaper = applyPa(ecgLin);
  const spotNom = applyTv(sChoiceRef);

  const defaultEsiHex = d.raw('#ff7000', { kind: 'color', jsEval: () => ({ space: 'srgb', coords: [1, 0x70 / 255, 0], alpha: 1 }) });
  d.addModifier('.soft-proof-ecg', [
    { name: '--gamut--sp-esi', node: defaultEsiHex },
    { name: '--gamut--sp-eby', node: baseYN },
    { name: '--gamut--sp-eds', node: dSub },
    { name: '--gamut--sp-esc', node: sChoice },
    { name: '--gamut-cmyk-spot', node: spotNom },
    { name: '--gamut-out', node: ecgPaper },
  ]);
  modifierNodes.push(baseYN, dSub, sChoice, spotNom, ecgPaper);

  // 4. Multi-substrate press profile rules + ECG spot ink preset rules
  const baseSel = '.soft-proof, .cmyk-from';
  const extraRules = [`${FIREFOX_SUPPORTS} { ${baseSel} { --gamut--sp-grid: .001; } }`];
  const fN = (x, sf = 3) => (Math.abs(x) < 1e-10 ? '0' : String(+x.toPrecision(sf)).replace(/^(-?)0\./, '$1.'));
  const postRules = (cls) => {
    const entries = [
      ['ps', (pr) => fN(1 - pr.lift, 3)],
      ['pn', (pr) => fN(pr.n, 3)],
      ['pt', (pr) => fN(pr.tvi, 3)],
      ['pb', (pr) => fN(pr.bpLin, 2)],
      ['pr', (pr) => fN(pr.paperLin[0] - 1, 3)],
      ['pg', (pr) => fN(pr.paperLin[1] - 1, 3)],
      ['po', (pr) => fN(pr.paperLin[2] - 1, 3)],
      ['dt', (pr) => fN(pr.tac, 2)],
    ];
    return PRESS_IDS.filter((x) => x !== 'fogra39').map((id) => {
      const pr = PRESS_PROFILES[id];
      const pairs = entries.map(([k, fn]) => [cls.varName.get(P[k].id), fn(pr)])
        .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
      const body = pairs.map(([k, v]) => `${k}: ${v};`).join(' ');
      return `.soft-proof.press-${id}, .cmyk-from.press-${id} { ${body} }`;
    });
  };

  for (const [k, v] of Object.entries(ECG_INKS)) {
    const hex = '#' + v.srgb.map((c) => Math.round(c * 255).toString(16).padStart(2, '0')).join('');
    extraRules.push(`.soft-proof-ecg.ecg-${k} { --gamut--sp-esi: ${hex}; }`);
    extraRules.push(`@container style(--gamut-spot-ink: ${k}) { .soft-proof-ecg { --gamut--sp-esi: ${hex}; } }`);
  }

  d.meta.modifierNodes = modifierNodes;
  d.meta.modeNodes = {
    alarm: { de: deNode.id, oog: alarmOut.id, heatmap: heatOut.id, dLab: dLabAl.id },
    plates: { c: plateC.id, m: plateM.id, y: plateY.id, k: plateK.id },
    ecg: { baseYN: baseYN.id, dSub: dSub.id, sChoice: sChoice.id, spot: spotNom.id, out: ecgPaper.id },
  };

  return {
    dag: d,
    scheduleOpts: { strictIntervals: true, strictSymbolic: false, maxBarriers: 18, fuseAffine: true },
    aliasBarrierToOutput: { barrier: '--gamut--sp-cnm', output: '--gamut-cmyk-cmy' },
    clsOpts: {
      selector: baseSel,
      hueRegister: { name: '--gamut--res', source: 'var(--gamut-in, #808080)' },
      prefix: '--gamut--sp-',
      styleSelectMode: 'container-only',
      publicRegisters: [
        { name: '--gamut-out', syntax: '<color>', inherits: true, initial: 'transparent' },
        { name: '--gamut-cmyk-cmy', syntax: '<color>', inherits: true, initial: 'transparent' },
      ],
      extraRules,
    },
    postRules,
    fnOpts: {
      fnName: '--gamut--sp-core',
      args: ['--gamut-in', '--gamut-gcr none', '--gamut-tac none', '--gamut-bpc none', '--gamut-press: fogra39'],
      fallback: 'transparent',
      outProp: '--gamut-cmyk-cmy',
      extraReachIds: [k1.id],
      overrideResultExpr: (refOf) =>
        `color-mix(in srgb-linear, color(from ${refOf(cmyFinalNom.id)} srgb-linear r g b / none), color(from ${refOf(k1.id)} srgb-linear none none none / calc(.5 + .5 * r)))`,
    },
    extraFnOpts: [],
    rawExtraFns: (() => {
      const spPool = new DagFnPool('--gamut--d');
      const coreExpr = '--gamut--sp-core(var(--gamut-in), var(--gamut-gcr), var(--gamut-tac), var(--gamut-bpc), var(--gamut-press))';
      // 1. --gamut-cmyk-from: strips packed k1 alpha -> / 1 (0 barriers, shares 100% of solver)
      const dc = new Dag('cmyk-from');
      const coreC = dc.raw(coreExpr, { kind: 'color', alpha: 'unit' });
      dc.output('--gamut-cmyk-cmy', dc.rel(coreC, 'srgb-linear', ['r', 'g', 'b'], 1));
      const cmykFn = lowerFn(dc, scheduleDag(dc, { maxBarriers: 0 }), spPool, {
        fnName: '--gamut-cmyk-from',
        args: ['--gamut-in', '--gamut-gcr', '--gamut-tac', '--gamut-bpc', '--gamut-press: fogra39'],
        fallback: 'transparent',
        outProp: '--gamut-cmyk-cmy',
      }).css;
      // 2. --gamut-soft-proof: applies dot-gain -> YN -> power-n -> paper-sim on packed (c,m,y / .5+.5*k1) (0 barriers)
      const ds = new Dag('soft-proof');
      const Ps = buildPressScalarsCombinator(ds);
      const pSim = ds.input('--gamut-paper-sim', { kind: 'num', defaultVal: 0, range: [-Infinity, Infinity] });
      const coreS = ds.raw(coreExpr, { kind: 'color', alpha: 'unit' });
      const effS = ds.rel(coreS, 'srgb-linear', ['r', 'g', 'b'].map((c) =>
        ds.mul(ds.ch(c), ds.sub(ds.add(1, Ps.pt), ds.mul(Ps.pt, ds.ch(c)))),
      ), 'alpha');
      const ynS = ds.rel(effS, 'srgb-linear', F.C0.map((row, i) =>
        ds.add(1, ds.mul(Ps.ps, ds.add(pressPolynomial(ds, row, false), ds.mul(ds.sub(ds.mul(2, ds.ch('alpha')), 1), pressPolynomial(ds, F.D1[i], true))))),
      ), 1);
      const pnS = ds.rel(ynS, 'srgb-linear', ['r', 'g', 'b'].map((c) => ds.pow(ds.max(0, ds.ch(c)), Ps.pn)), 1);
      const paS = ds.rel(pnS, 'srgb-linear', [
        ds.mul(ds.ch('r'), ds.add(1, ds.mul(pSim, Ps.pr))),
        ds.mul(ds.ch('g'), ds.add(1, ds.mul(pSim, Ps.pg))),
        ds.mul(ds.ch('b'), ds.add(1, ds.mul(pSim, Ps.po))),
      ], 1);
      ds.output('--gamut-out', paS);
      let spFn = lowerFn(ds, scheduleDag(ds, { maxBarriers: 0 }), spPool, {
        fnName: '--gamut-soft-proof',
        args: ['--gamut-in', '--gamut-gcr', '--gamut-tac', '--gamut-bpc', '--gamut-paper-sim none', '--gamut-press: fogra39'],
        fallback: 'var(--gamut-in, transparent)',
        outProp: '--gamut-out',
      }).css;
      // Fast-path default paper-sim=0 inside --gamut-soft-proof() (both specialized fogra39 and generic presses):
      // fold `1 + .14` -> `1.14` and skip outer paper-tint color(from) whenever --gamut-paper-sim is unset/none/0.
      spFn = spFn.replaceAll('1 + .14 - .14 *', '1.14 - .14 *');
      const uMap = new Map();
      spFn = spFn.replace(/^\s*(--_u[345]):\s*([^\n]+);\n/gm, (_, k, v) => { uMap.set(k, v); return ''; });
      spFn = spFn.replace(
        /result:\s*(color\(from (color\(from color\(from color\(from --gamut--(?:ks-)?sp-core[^\n]+?\)\)) srgb-linear calc\(r \* \(1 \+ var\(--(?:_p0|gamut-paper-sim), 0\)[^\n]+);/g,
        (_, fullExpr, innerPn) => {
          let slow = fullExpr;
          for (const [k, v] of uMap) slow = slow.replaceAll(`var(${k})`, v);
          return `result: if((not style(--gamut-paper-sim)) or style(--gamut-paper-sim: none) or style(--gamut-paper-sim: 0): ${innerPn}; else: ${slow});`;
        },
      );
      return [spFn, cmykFn];
    })(),
  };
}

// ---------------------------------------------------------------------------
// 4. Bundle API (`buildSpectralDags` + `compileSpectralBundle`)
// ---------------------------------------------------------------------------
export function buildSpectralDags() {
  const map = new Map();
  map.set('spectral-31', buildSpectral31Part());
  map.set('soft-proof', buildSoftProofPart());
  return map;
}

const br11 = (s) => zlib.brotliCompressSync(Buffer.from(s), {
  params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11 },
}).length;

// Deduplicate `@property` rules across parts in a single bundle CSS string.
function dedupProperties(cssList) {
  const seen = new Set();
  const out = [];
  for (const css of cssList) {
    const lines = css.split('\n');
    const kept = [];
    for (const line of lines) {
      const m = /^@property\s+([^\s{]+)/.exec(line);
      if (m) {
        if (seen.has(m[1])) continue;
        seen.add(m[1]);
      }
      kept.push(line);
    }
    out.push(kept.join('\n'));
  }
  return { css: out.join('\n'), propertyCount: seen.size };
}

export function compileSpectralBundle({ pool = new DagFnPool('--gamut--d') } = {}) {
  const dags = buildSpectralDags();
  const classChunks = [];
  const fnByPart = new Map();
  const perPart = {};

  for (const partName of SPECTRAL_PARTS) {
    const { dag, scheduleOpts, clsOpts, postRules, aliasBarrierToOutput, fnOpts, extraFnOpts = [], rawExtraFns = [] } = dags.get(partName);
    const sched = scheduleDag(dag, { ...scheduleOpts, bankSlots: sharedBankSlots('o', clsOpts.extraRegisters) });
    const cls = lowerClass(dag, sched, clsOpts);
    let baseCss = cls.css;
    if (aliasBarrierToOutput) {
      // Reuse an existing public `<color>` @property (e.g. `--gamut-cmyk-cmy`) directly as the barrier
      // instead of allocating a redundant private `@property` + passthrough declaration!
      const { barrier, output } = aliasBarrierToOutput;
      const bEsc = barrier.replace(/-/g, '\\-');
      const oEsc = output.replace(/-/g, '\\-');
      baseCss = baseCss
        .replace(new RegExp(`^@property\\s+${bEsc}\\s*\\{[^}]*\\}\\n?`, 'm'), '')
        .replace(new RegExp(`\\s*${oEsc}:\\s*var\\(${bEsc}\\);`), '')
        .replaceAll(barrier, output);
    }
    let extraPost = '';
    if (postRules) {
      const pr = postRules(cls);
      if (Array.isArray(pr)) {
        extraPost = pr.join('\n');
      } else {
        extraPost = pr.rules.join('\n');
        if (pr.lrSelVar) {
          const esc = pr.lrSelVar.replace(/-/g, '\\-');
          baseCss = baseCss.replace(
            new RegExp(`(${esc}):\\s*([^;]+);`),
            `--gamut--s31-d65-full: $2; --gamut--s31-d65: var(--gamut--s31-d65-full); $1: var(--gamut--s31-d65);`,
          );
        }
        if (pr.d65OutCss && pr.lmsoVar && pr.gnoVar) {
          const esc = (s) => s.replace(/-/g, '\\-');
          const baseRuleRe = /^(\.spectral-31, [^{]+\{\s*)([^}]+?)(\s*\})/m;
          const bm = baseRuleRe.exec(baseCss);
          if (bm) {
            let body = bm[2];
            const takeDecl = (prop) => {
              const re = new RegExp(`(?:^|\\s)${esc(prop)}:\\s*([^;]+);`);
              const dm = re.exec(body);
              if (!dm) throw Error(`Missing ${prop} in spectral-31 base rule`);
              body = body.replace(dm[0], '');
              return dm[1].trim();
            };
            const lmsoExpr = takeDecl(pr.lmsoVar);
            const gnoExpr = takeDecl(pr.gnoVar);
            const outGenExpr = takeDecl('--gamut-out');
            body = `${body.trim()} --gamut--s31-outg: ${outGenExpr}; --gamut-out: ${pr.d65OutCss};`;
            baseCss = baseCss.replace(baseRuleRe, `${bm[1]}${body}${bm[3]}`);
            const nonD65Bundle = `${pr.gnoVar}: ${gnoExpr}; ${pr.lmsoVar}: ${lmsoExpr}; --gamut-out: var(--gamut--s31-outg);`;
            extraPost = extraPost.replaceAll('__NON_D65_OUT__: 1;', nonD65Bundle);
            // Also wire non-D65 @container illuminant rules in baseCss to enable gno/lmso/outGenExpr!
            baseCss = baseCss.replace(
              /(@container style\(--gamut-illuminant:\s*[^)]+\)\s*\{\s*\.spectral-31[^{]*\{)([^}]+)(\}\s*\})/g,
              (full, head, cbody, tail) => `${head}${cbody.trim()} ${nonD65Bundle} ${tail}`,
            );
          }
        }
        if (pr.kmEarlyRules?.length) {
          const cqIdx = baseCss.indexOf('@container style(--gamut-illuminant:');
          const block = `\n${pr.kmEarlyRules.join('\n')}\n`;
          if (cqIdx >= 0) baseCss = baseCss.slice(0, cqIdx) + block + baseCss.slice(cqIdx);
          else baseCss += block;
        }
        if (pr.lwVar) {
          const kIdx = baseCss.indexOf('@container style(--gamut-illuminant: kelvin)');
          if (kIdx >= 0) {
            const esc = pr.lwVar.replace(/-/g, '\\-');
            const m = new RegExp(`${esc}:\\s*(color-mix[^;]+);`).exec(baseCss.slice(kIdx));
            if (m) extraPost = extraPost.replace('__LW_KELVIN__', m[1]);
          }
        }
      }
    }
    const clsCss = extraPost ? `${baseCss}\n${extraPost}` : baseCss;
    // For Chrome @function --gamut--sp-core, typed <color> params cost 0 @property — allow 28 barriers so
    // nQ1, nD0, g0, nG2, and sqLab(d1c/m/y/Ak) compute ONCE instead of 2-6x!
    const fnSched = partName === 'soft-proof'
      ? scheduleDag(dag, { ...scheduleOpts, maxBarriers: 22 })
      : sched;
    const mainFn = lowerFn(dag, fnSched, pool, fnOpts);
    if (partName === 'soft-proof') {
      // Mirror soft-proof class speedups inside Chrome @function --gamut--ks-sp-core():
      //   1. Replace k0 clamp/div with progress(..., 0, .85)
      //   2. Fast-path default bpc=0 on lT (`--_b0`)
      //   3. Split FOGRA39 `--gamut--ks-sp-core` after `--_b4` (`x0`) into a child thunk `--gamut--k-ks-sp-tail()`
      //      so `--_zk` sits in the parent function_context and short-circuits `--_b3` (xB), `--_b5` (k0),
      //      `--_b6` (cmy0), and `--_b7` (yn0) on exact zero-K colors (`min(x0) <= 0 => k0 === 0`).
      mainFn.css = mainFn.css
        .replace(/clamp\(0, \(1 - 1 \/ \(1 \+ max\(0, b \* ([rg])\)\)\) \/ \.85, 1\)/g, 'progress(1 - 1 / (1 + max(0, b * $1)), 0, .85)')
        .replace(
          /(--_b\d+:\s*--gamut--dc\d+\()(lab\(from color\(from (var\(--gamut-in, #808080\)) srgb-linear calc\(r \+ var\(--_p2, 0\)[^;]+l a b\))(\);)/,
          (_, head, expr, src, tail) => `${head}if((not style(--gamut-bpc)) or style(--gamut-bpc: none) or style(--gamut-bpc: 0): lab(from ${src} l a b / 1); else: ${expr})${tail}`,
        );
      const ksM = /@function --gamut--ks-sp-core\(([^\n]+)\)\s*returns <color>\s*\{([\s\S]*?)\n\}/.exec(mainFn.css);
      if (ksM) {
        const rawParams = ksM[1], fnBody = ksM[2];
        const params = [];
        let depth = 0, st = 0;
        for (let i = 0; i < rawParams.length; i++) {
          const ch = rawParams[i];
          if (ch === '(') depth++;
          else if (ch === ')') depth--;
          else if (ch === ',' && depth === 0) { params.push(rawParams.slice(st, i).trim()); st = i + 1; }
        }
        params.push(rawParams.slice(st).trim());
        const parseP = (p) => { const idx = p.indexOf(':'); return { lhs: p.slice(0, idx).trim(), val: p.slice(idx + 1).trim() }; };
        const parsed = params.map(parseP);
        const byName = (nm) => parsed.find((p) => p.lhs.startsWith(nm + ' ') || p.lhs === nm);
        const byReason = (reason) => {
          const idx = fnSched.orderedBarriers.findIndex((id) => dag.nodes[id].op === 'pin' && dag.nodes[id].reason === reason);
          return idx >= 0 ? byName(`--_b${idx}`) : null;
        };
        const pB0 = byReason('fl5-in-lab-once') ?? byName('--_b0');
        const pB2 = byReason('sp-target-rows') ?? byName('--_b2');
        const pB3 = byReason('sp-anchor-kb') ?? byName('--_b3');
        const pB4 = byReason('sp-anchor-k0') ?? byName('--_b4');
        const pB5 = byReason('sp-k-init') ?? byName('--_b5');
        const pB6 = byReason('yn-y2') ?? byName('--_b6');
        const pB7 = byReason('sp-yn0') ?? byName('--_b7');
        const pB8 = byReason('sp-L0') ?? byName('--_b8');
        const pB9 = byReason('ciede2000-whitener') ?? byName('--_b9');
        const pB10 = byReason('sp-jac-c') ?? byName('--_b10');
        const pB11 = byReason('sp-grad0') ?? byName('--_b11');
        const pB13 = byReason('sp-jac-m') ?? byName('--_b13');
        const pB14 = byReason('sp-jac-y') ?? byName('--_b14');
        const pB15 = byReason('sp-cmy1') ?? byName('--_b15');
        const pB16 = byReason('sp-Ak') ?? byName('--_b16');
        const pB17 = byReason('sp-k1') ?? byName('--_b17');
        const pB18 = byReason('sp-grad2') ?? byName('--_b18');
        const pB19 = parsed.find((p) => p.val.startsWith('lab(from var(') && p.val.includes('100 - l') && pB18 && p.val.includes(pB18.lhs.split(' ')[0])) ?? byName('--_b19');
        const bNameOf = (p) => p.lhs.split(' ')[0];
        const ynUs = parsed.filter((p) => p.val.startsWith('calc(1 + 1 * ('));
        if (pB0 && pB2 && pB3 && pB4 && pB5 && pB6 && pB7 && ynUs.length === 3) {
          const [pU3, pU4, pU5] = ynUs;
          const foldFnFogra = (v) => v
            .replaceAll('1 + 1 * (', '1 + (')
            .replaceAll('calc(.5 * 1 * 100%)', '50%')
            .replace(/pow\(max\(0, 2 \* ([rgb]) \* alpha\), 1\.7\)/g, 'pow(max(0, 2 * $1), 1.7)')
            .replace(/1 \+ \.14 \+ sqrt\(max\(0, 1 \+ \.14 \* \(2 \+ \.14 - 4 \* ([rgb])\)\)\)/g, '1.14 + sqrt(max(0, 1.2996 - .56 * $1))');
          for (const p of parsed) p.val = foldFnFogra(p.val);
          let fnBodyFolded = foldFnFogra(fnBody);
          pB2.val = pB2.val.replace(/\) \/ 1\)/g, '))');
          // 1. Fast-path bpc=0 on pB0
          if (pB0.val.includes('--gamut-bpc')) {
            pB0.val = `if((not style(--gamut-bpc)) or style(--gamut-bpc: none) or style(--gamut-bpc: 0): lab(from var(--gamut-in, #808080) l a b / 1); else: ${pB0.val})`;
          }
          // 2. Partition: head params up through first of (pB3, pB9) plus pB4 (x0) and 7-state --_zk; mid gets rest up to pB18; end gets pB18..end
          const ZERO = 'color(srgb-linear 0 0 0)';
          const LAB_ZERO = 'lab(50 0 0)';
          const LCH_ZERO = 'lch(0 0 0)';
          const skExpr = 'max(0, sign(min(r, g + .04, b)), min(max(0, sign(r)), max(0, sign(max(r, g, b) - 1))), min(max(0, sign(g - 1)), max(0, sign(1 - b))))';
          const c0Expr = 'max(0, sign(-.01 - r)) * max(0, sign(g)) * max(0, sign(b))';
          const y1Expr = 'max(0, sign(b - 1.05)) * max(0, sign(r + .045)) * max(0, sign(.88 - g))';
          const m0Expr = 'max(0, sign(-.05 - g)) * max(0, sign(r)) * max(0, sign(b))';
          const y0Expr = 'max(0, sign(-.25 - b)) * max(0, sign(r)) * max(0, sign(g))';
          const idxSplit = Math.min(parsed.indexOf(pB3), pB9 ? parsed.indexOf(pB9) : Infinity);
          const idxPress = parsed.findIndex((p) => p.lhs.startsWith('--gamut-press'));
          const headBase = parsed.slice(0, idxSplit);
          if (idxPress >= 0) headBase.splice(idxPress + 1, 0, { lhs: '--_pf', val: '0' });
          const headParams = [
            ...headBase,
            pB4,
            { lhs: '--_zk <color>', val: `color(from var(${bNameOf(pB4)}) srgb-linear max(0, sign(min(r, g, b))) ${skExpr} calc((1 - ${skExpr}) * (${c0Expr} * (2 - ${y1Expr}) + ${m0Expr} * 3 + ${y0Expr} * 4)) / 1)` },
          ];
          const tailAll = parsed.slice(idxSplit).filter((p) => p !== pB4);
          const zkCond = '(not style(--_zk: color(srgb-linear 1 1 0)))';
          const skipKCond = '((not style(--_zk: color(srgb-linear 1 1 0))) and (not style(--_zk: color(srgb-linear 0 1 0))))';
          const is1DCond = 'style(--_zk: color(srgb-linear 0 0 1))';
          const pinC0Cond = 'style(--_zk: color(srgb-linear 0 0 1)) or style(--_zk: color(srgb-linear 0 0 2))';
          const pinC0OnlyFn = 'style(--_zk: color(srgb-linear 0 0 2))';
          const pinM0Cond = 'style(--_zk: color(srgb-linear 0 0 3))';
          const pinY0Cond = 'style(--_zk: color(srgb-linear 0 0 4))';
          pB3.val = `if(${zkCond}: ${ZERO}; else: ${pB3.val})`;
          pB5.val = `if(${zkCond}: ${ZERO}; else: ${pB5.val})`;
          pB6.val = `if(${is1DCond}: ${ZERO}; ${zkCond}: ${buildCmy0ZeroKCss(bNameOf(pB2), bNameOf(pB4))}; else: ${pB6.val})`;
          const ynZeroK = `srgb-linear ${stripYnD1(pU3.val)} ${stripYnD1(pU4.val)} ${stripYnD1(pU5.val)} / 1`;
          pB7.val = `if(${is1DCond}: ${ZERO}; ${zkCond}: color(from var(${bNameOf(pB6)}) ${ynZeroK}); else: ${pB7.val})`;
          if (pB8) pB8.val = `if(${is1DCond}: ${LAB_ZERO}; else: ${pB8.val})`;
          if (pB9) {
            const wRegWarm = `lch(from var(${bNameOf(pB0)}) clamp(10, 100 * (1 + .00975 * c) / (1 + .02925 * c), 100) calc(clamp(10, 33.333 * (1 + .00975 * c), 100) / (1 + .015 * abs(l - 50))) mod(h, 180) / 1)`;
            pB9.val = `if(${is1DCond}: ${LCH_ZERO}; ${pinC0OnlyFn}: ${wRegWarm}; else: ${pB9.val})`;
          }
          if (pB10) pB10.val = `if(${pinC0Cond}: ${LAB_ZERO}; else: ${pB10.val})`;
          if (pB11) pB11.val = `if(${is1DCond}: ${LAB_ZERO}; else: ${pB11.val})`;
          if (pB13) pB13.val = `if(${is1DCond} or ${pinM0Cond}: ${LAB_ZERO}; else: ${pB13.val})`;
          if (pB14) pB14.val = `if(${is1DCond} or ${pinY0Cond}: ${LAB_ZERO}; else: ${pB14.val})`;
          if (pB16) pB16.val = `if(${skipKCond}: ${LAB_ZERO}; else: ${pB16.val})`;
          if (pB17) pB17.val = `if(${skipKCond}: ${ZERO}; else: ${pB17.val})`;
          if (pB15) {
            const m0LchFn = `lch(from var(${bNameOf(pB0)}) l c mod(h + 60, 360) / clamp(.1, (157.5 - mod(h + 60, 360)) / 64.9, .98))`;
            const wL1 = 'pow(1 + .015 * abs(l - 50), -2)';
            const wC1 = 'pow(1 + .02925 * c, -2)';
            const Lc1 = '(93.372 + alpha * (-51.833 + alpha * (19.842 + alpha * (-43.721 + 30.831 * alpha))))';
            const Lp1 = '(-51.833 + alpha * (39.684 + alpha * (-131.163 + 123.324 * alpha)))';
            const Cc1 = '(88.848 + alpha * (-14.728 + alpha * (-89.054 + alpha * (228.791 - 119.775 * alpha))))';
            const Cp1 = '(-14.728 + alpha * (-178.108 + alpha * (686.373 - 479.1 * alpha)))';
            const hc1 = '(154.389 + alpha * (-37.749 + alpha * (-46.055 + alpha * (-.308 + 28.017 * alpha))))';
            const hp1 = '(-37.749 + alpha * (-92.11 + alpha * (-.924 + 112.068 * alpha)))';
            const wH1 = `(${Cc1} * ${Cc1} * .0003046 * pow(1 + .00975 * c, -2))`;
            const cmy1_1D = `color(from lch(from ${m0LchFn} 50 0 0 / clamp(0, alpha + (${wL1} * (l - ${Lc1}) * ${Lp1} + ${wC1} * (c - ${Cc1}) * ${Cp1} + ${wH1} * (h - ${hc1}) * ${hp1}) / (${wL1} * ${Lp1} * ${Lp1} + ${wC1} * ${Cp1} * ${Cp1} + ${wH1} * ${hp1} * ${hp1} + .0001) + .0048, 1)) srgb-linear 0 alpha 1 / 1)`;
            pB15.val = `if(${is1DCond}: ${cmy1_1D}; else: ${pB15.val})`;
          }
          const fmtP = (ps) => ps.map((p) => `${p.lhs}: ${p.val}`).join(', ');
          const idxB18 = pB17 && pB18 ? tailAll.indexOf(pB18) : -1;
          const b15Name = bNameOf(pB15), b17Name = bNameOf(pB17);
          const b18NeedleA = `color(from color-mix(in srgb-linear, alpha(from var(${b15Name}) / none), color(from var(${b17Name}) var(--_r0) / calc(.5 + .5 * r))) srgb-linear var(${pU3.lhs}) var(${pU4.lhs}) var(${pU5.lhs}) / 1)`;
          const b18NeedleB = `color(from color-mix(in srgb-linear, color(from var(${b15Name}) srgb-linear r g b / none), color(from var(${b17Name}) var(--_r0) / calc(.5 + .5 * r))) srgb-linear var(${pU3.lhs}) var(${pU4.lhs}) var(${pU5.lhs}) / 1)`;
          const b18Needle = pB18?.val.includes(b18NeedleA) ? b18NeedleA : pB18?.val.includes(b18NeedleB) ? b18NeedleB : null;
          let replacement;
          if (idxB18 > 0 && b18Needle) {
            const b18Fast = `color(from var(${b15Name}) ${ynZeroK})`;
            const b18Zk = pB18.val.replace(b18Needle, `if(style(${b17Name}: ${ZERO}): ${b18Fast}; else: ${b18Needle})`);
            pB18.val = `if(${is1DCond}: ${LAB_ZERO}; else: ${b18Zk})`;
            if (pB19) pB19.val = `if(${is1DCond}: ${LAB_ZERO}; else: ${pB19.val})`;
            // Skip Block 2 + TAC + cmy1DNom in fnBody when 1D edge & default TAC, and fuse FOGRA39 soft-proof (`--_pf: 1`)
            // directly inside --gamut--k-ks-sp-end() so 1D skips cmy1DNom/sqrt/applyYn and skipK skips 4D K-polynomials!
            const tacDefaultCond = '((not style(--gamut-tac)) or style(--gamut-tac: none) or style(--gamut-tac: 3))';
            const cmy1DNomFn = `color(from var(${b15Name}) srgb-linear 0 calc(2 * g / (1.14 + sqrt(max(0, 1.2996 - .56 * g)))) 1 / 1)`;
            const out1DFusedFn = `color(from var(${b15Name}) srgb-linear pow(max(0, 1 - .1444 * g), 1.7) pow(max(0, .9063 - .882 * g), 1.7) pow(max(0, .052 * g), 1.7))`;
            const pfDotGain = 'srgb-linear calc(r * (1.14 - .14 * r)) calc(g * (1.14 - .14 * g)) calc(b * (1.14 - .14 * b))';
            const pfPow = 'srgb-linear pow(max(0, r), 1.7) pow(max(0, g), 1.7) pow(max(0, b), 1.7)';
            const b15Esc = b15Name.replace(/-/g, '\\-');
            const b17Esc = b17Name.replace(/-/g, '\\-');
            fnBodyFolded = fnBodyFolded
              .replace(new RegExp(`(--_u\\d+:\\s*)(color\\(from color-mix\\(in srgb-linear, color\\(from color\\(from color-mix\\(in srgb-linear, var\\(${b15Esc}\\),[^;\\n]+);`),
                (_, lhs, expr) => `${lhs}if(style(--_pf: 1) and ${tacDefaultCond} and ${is1DCond}: transparent; ${tacDefaultCond} and ${is1DCond}: ${cmy1DNomFn}; else: ${expr});`)
              .replace(new RegExp(`(result:\\s*)(color-mix\\(in srgb-linear, color\\(from (var\\(--_u\\d+\\)) srgb-linear r g b \\/ none\\), color\\(from var\\(${b17Esc}\\)[^;\\n]+);`),
                (_, lhs, expr, uRef) => {
                  const pfSkipK = `color(from color(from color(from ${uRef} ${pfDotGain}) ${ynZeroK}) ${pfPow})`;
                  const pfFull = `color(from color(from color(from ${expr} ${pfDotGain}) srgb-linear var(${pU3.lhs}) var(${pU4.lhs}) var(${pU5.lhs}) / 1) ${pfPow})`;
                  return `${lhs}if(style(--_pf: 1) and ${tacDefaultCond} and ${is1DCond}: ${out1DFusedFn}; style(--_pf: 1) and ${skipKCond}: ${pfSkipK}; style(--_pf: 1): ${pfFull}; ${skipKCond}: color(from ${uRef} srgb-linear r g b / .5); else: ${expr});`;
                });
            if (rawExtraFns[0]?.includes('@function --gamut--ks-soft-proof(')) {
              const callPf = '--gamut--ks-sp-core(var(--gamut-in), var(--gamut-gcr), var(--gamut-tac), var(--gamut-bpc), var(--gamut-press), 1)';
              rawExtraFns[0] = rawExtraFns[0].replace(
                /@function --gamut--ks-soft-proof\([^\n]+\) returns <color> \{[\s\S]*?\n\}/,
                `@function --gamut--ks-soft-proof(--gamut-in: initial, --gamut-gcr: initial, --gamut-tac: initial, --gamut-bpc: initial, --gamut-paper-sim: initial, --gamut-press: fogra39) returns <color> {\n  result: if((not style(--gamut-paper-sim)) or style(--gamut-paper-sim: none) or style(--gamut-paper-sim: 0): ${callPf}; else: color(from ${callPf} srgb-linear calc(r * (1 + var(--gamut-paper-sim, 0) * -.0559)) calc(g * (1 + var(--gamut-paper-sim, 0) * -.0713)) calc(b * (1 + var(--gamut-paper-sim, 0) * -.121))));\n}`,
              );
            }
            const midParams = tailAll.slice(0, idxB18);
            const endParams = tailAll.slice(idxB18);
            // Outer lT-direct 1D warm-edge fast exit inside --gamut--ks-sp-core(): skips yT, uw, x0, zk, tail, and end completely!
            const idxB0 = headParams.indexOf(pB0);
            const coreArgs = headParams.slice(0, idxB0 + 1);
            const headRest = headParams.slice(idxB0 + 1);
            const m0LchFn0 = `lch(from var(${bNameOf(pB0)}) l c mod(h + 60, 360) / clamp(.1, (157.5 - mod(h + 60, 360)) / 64.9, .98))`;
            const wL1 = 'pow(1 + .015 * abs(l - 50), -2)', wC1 = 'pow(1 + .02925 * c, -2)';
            const Lc1 = '(93.372 + alpha * (-51.833 + alpha * (19.842 + alpha * (-43.721 + 30.831 * alpha))))', Lp1 = '(-51.833 + alpha * (39.684 + alpha * (-131.163 + 123.324 * alpha)))';
            const Cc1 = '(88.848 + alpha * (-14.728 + alpha * (-89.054 + alpha * (228.791 - 119.775 * alpha))))', Cp1 = '(-14.728 + alpha * (-178.108 + alpha * (686.373 - 479.1 * alpha)))';
            const hc1 = '(154.389 + alpha * (-37.749 + alpha * (-46.055 + alpha * (-.308 + 28.017 * alpha))))', hp1 = '(-37.749 + alpha * (-92.11 + alpha * (-.924 + 112.068 * alpha)))';
            const wH1 = `(${Cc1} * ${Cc1} * .0003046 * pow(1 + .00975 * c, -2))`;
            const m1LchFn0 = `lch(from ${m0LchFn0} 50 0 0 / clamp(0, alpha + (${wL1} * (l - ${Lc1}) * ${Lp1} + ${wC1} * (c - ${Cc1}) * ${Cp1} + ${wH1} * (h - ${hc1}) * ${hp1}) / (${wL1} * ${Lp1} * ${Lp1} + ${wC1} * ${Cp1} * ${Cp1} + ${wH1} * ${hp1} * ${hp1} + .0001) + .0048, 1))`;
            const lab1dFnCond = `style(${bNameOf(pB0)}: lab(from var(${bNameOf(pB0)}) l a b / sign(min(a - 15, b - 58, 85 - b, b - a - 3, l - 53.4, a + .85 * b - 110, l + .55 * a - 85))))`;
            const fast1dOutFn = `color(from ${m1LchFn0} srgb-linear pow(max(0, 1 - .1444 * alpha), 1.7) pow(max(0, .9063 - .882 * alpha), 1.7) pow(max(0, .052 * alpha), 1.7) / 1)`;
            const fast1dCmyFn = `color(from ${m1LchFn0} srgb-linear 0 calc(2 * alpha / (1.14 + sqrt(max(0, 1.2996 - .56 * alpha)))) 1 / .5)`;
            replacement = `@function --gamut--k-ks-sp-end(${fmtP(endParams)}) returns <color> {\n${fnBodyFolded}\n}\n@function --gamut--k-ks-sp-tail(${fmtP(midParams)}) returns <color> {\n  result: --gamut--k-ks-sp-end();\n}\n@function --gamut--k-ks-sp-head(${fmtP(headRest)}) returns <color> {\n  result: --gamut--k-ks-sp-tail();\n}\n@function --gamut--ks-sp-core(${fmtP(coreArgs)}) returns <color> {\n  result: if(${tacDefaultCond} and ${lab1dFnCond} and style(--_pf: 1): ${fast1dOutFn}; ${tacDefaultCond} and ${lab1dFnCond}: ${fast1dCmyFn}; else: --gamut--k-ks-sp-head());\n}`;
          } else {
            replacement = `@function --gamut--k-ks-sp-tail(${fmtP(tailAll)}) returns <color> {\n${fnBodyFolded}\n}\n@function --gamut--ks-sp-core(${fmtP(headParams)}) returns <color> {\n  result: --gamut--k-ks-sp-tail();\n}`;
          }
          mainFn.css = mainFn.css.slice(0, ksM.index) + replacement + mainFn.css.slice(ksM.index + ksM[0].length);
        }
      }
    }
    const extras = extraFnOpts.map((opts) => lowerFn(dag, sched, pool, opts));

    classChunks.push(clsCss);
    fnByPart.set(partName, [mainFn.css, ...extras.map((e) => e.css), ...rawExtraFns].join('\n'));
    perPart[partName] = {
      nodes: dag.nodes.length,
      barriers: sched.stats.barrierCount,
      concreteTokens: sched.stats.concreteTokens,
      symbolicTokens: sched.stats.symbolicTokens,
      colorFromDepth: sched.stats.colorFromDepth,
      calcDepth: sched.stats.calcDepth,
      evalTerms: sched.stats.evalTerms,
      unprovenOps: sched.safety.unsafe.length,
      classRawBytes: clsCss.length,
      classBr11Bytes: br11(clsCss),
      fnRawBytes: fnByPart.get(partName).length,
      fnBr11Bytes: br11(fnByPart.get(partName)),
      maxBarrierDepth: Math.max(mainFn.maxBarrierDepth, ...extras.map((e) => e.maxBarrierDepth)),
    };
  }

  const { css: classCss, propertyCount } = dedupProperties(classChunks);
  const allFnCss = [pool.emit(), ...fnByPart.values()].join('\n');
  const stats = {
    rawBytes: classCss.length,
    br11Bytes: br11(classCss),
    propertyCount,
    fnRawBytes: allFnCss.length,
    fnBr11Bytes: br11(allFnCss),
    perPart,
  };

  return { classCss, fnByPart, pool, dags, stats };
}
