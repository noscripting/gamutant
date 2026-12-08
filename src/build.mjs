// Builds the six themed bundles (registry.mjs BUNDLES) independently against a shared fixed output-class
// register ABI, composes gamutant-all.css verbatim from them, and compiles fn/gamutant-fn.css directly from PartIR.
// AST passes live in modules/build-passes.mjs, @function wiring in modules/fn-wiring.mjs, shipping in modules/ship.mjs.
import { writeFileSync, mkdirSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { nest, across, share } from './lib/fold.mjs';
import { spectralMixPart } from './modules/spectral-mix.mjs';
import { ALL, BUNDLES, FN_SHEET, REGISTRY } from './registry.mjs';
import { contrastColor, readableTextBgPart, readableTextPart } from './modules/contrast.mjs';
import { SHARED_CURRENT_CSS, coreParts } from './modules/core.mjs';
import { extractPart } from './modules/extract.mjs';
import { evalPool } from './modules/functions.mjs';
import { bt2390PqPart, hdrColorPart, hdrSpacesPart, rec2100Part } from './modules/hdr.mjs';
import { hdrTonePart } from './modules/hdr-tone.mjs';
import { zcamPart, cam16VcPart } from './modules/zcam.mjs';
import { softProofPart, softProofAlarmPart, softProofEcgPart } from './modules/soft-proof.mjs';
import { pipeV2Part } from './modules/stage-mux.mjs';
import { hwTargetFitPart, hwGamutCheckPart, hwChromaBoostPart } from './modules/hw-alu.mjs';
import { designSystemPart } from './modules/design-system.mjs';
import { paletteSolvePart } from './modules/palette-solve.mjs';
import { rampPart } from './modules/ramp.mjs';
import { daltonizePart, crispPart } from './modules/daltonize.mjs';
import { spectral31Part, spectral31PresetsPart, spectralThinFilmPart, spectralFluorescePart } from './modules/spectral-31.mjs';
import { minde } from './modules/mapping.mjs';
import { colorInterpolatePart, layersPart, mixPart, paintPart, stopsPart } from './modules/mix.mjs';
import { cmykPart, okhslFromPart, okhslPart, okhsvPart } from './modules/spaces.mjs';
import { iccCmykPart } from './modules/icc-cmyk.mjs';
import { relightPart } from './modules/relight.mjs';
import { kelvinPart } from './modules/kelvin.mjs';
import { cvdSimPart } from './modules/cvd-sim.mjs';
import { adaptPart } from './modules/adapt.mjs';
import { deltaEPart, contrastScorePart } from './modules/metrics.mjs';
import { hctGamutTransformPart, minde3dPart, ciede2000FitPart, cam16FitPart } from './modules/gma.mjs';
import { extract24Part, apcaSolveParts, paintUnmixPart } from './modules/solve.mjs';
import { lutFilmicPart, lutCinePart, lutKodakPart } from './modules/lut.mjs';
import { pipePart } from './modules/pipe.mjs';
import { demoteBarriers, promoteHotBarriers } from './modules/css-linker.mjs';
import { topRules, peephole } from './modules/build-passes.mjs';
import { compileFunctionsBundle } from './modules/fn-wiring.mjs';
import { ALL_BANNER, shipFunctions, shipSheet, formatFnSheet } from './modules/ship.mjs';
import { BUNDLE_TAG, isFixedAbi, bankFixedAbi, formatBundleBanner, composeAllFromBundles } from './modules/bundle-abi.mjs';
export * from './modules/mapping.mjs';
export * from './modules/common.mjs';
export * from './modules/extract.mjs';
export { topRules, peephole };

const postcss = createRequire(import.meta.url)('postcss');

// The function forms, in the sheet's order: registry.mjs's fn, one a part
export const FUNCTIONS = REGISTRY.filter((p) => p.fn).map(({ part, fn }) => ({ cls: part, ...fn }));

const DISJOINT_OUTPUT_PARTS = new Set(['pipe', 'pipe-v2', 'check', 'system', 'ramp', 'palette-solve', 'fit-gradient', 'contrast-score', 'delta-e', 'theme-solve', 'bt2390-pq', 'color-extract', 'extract-24', 'color-equal']);

const PINNED_BANK_EXACT = new Set(['--gamut--mt-yf', '--gamut--th-t2', '--gamut--tgt', '--gamut--gma-tgt']);
const PINNED_BARRIER_EXACT = new Set([
  '--gamut--wc-off', '--gamut--pu-k0', '--gamut--pu-det',
  '--gamut--mt-yt',
]);
const PROP_OUT = "@property --gamut-out { syntax: '<color>'; inherits: true; initial-value: transparent; }";
const DEFAULT_BARRIERS = { varBudget: 52000, calcDepthBudget: 50, maxDupBytes: 6000, maxDupUs: 250 };

export function exclusiveGroupsFor(css = '', prefix = CLASS_PREFIX) {
  const outputs = new Map();
  if (css) {
    const root = postcss.parse(css);
    const partSet = new Set(REGISTRY.map((r) => prefix + r.part));
    const clsRe = new RegExp(`\\.(${prefix}[a-z0-9-]+)(?![\\w-])`, 'g');
    root.walkRules((r) => {
      if (r.parent?.type === 'atrule' && (r.parent.name === 'keyframes' || r.parent.name === 'function')) return;
      const hits = [...r.selector.matchAll(clsRe)].map((m) => m[1]).filter((c) => partSet.has(c));
      if (!hits.length) return;
      r.walkDecls((d) => {
        if (d.prop.startsWith('--gamut-') && !d.prop.startsWith('--gamut--')) {
          for (const c of hits) {
            if (!outputs.has(c)) outputs.set(c, new Set());
            outputs.get(c).add(d.prop);
          }
        }
      });
    });
  }
  const map = new Map();
  for (const { part, more } of REGISTRY) {
    const cls = prefix + part;
    const outs = outputs.get(cls);
    const bankKey = part === 'pipe' ? 'u_pipe'
      : css
        ? (outs?.has('--gamut-text') ? 't' : outs?.has('--gamut-out') ? 'o' : `u_${part}`)
        : (part === 'readable-text' || part === 'contrast-color' || part === 'apca-text' || part === 'wcag-cvd' ? 't'
          : DISJOINT_OUTPUT_PARTS.has(part) ? `u_${part}` : 'o');
    const unit = part === 'palette-step' || part === 'hct' ? 'palette'
      : part.startsWith('rec2100-') ? 'rec2100'
        : part === 'jzazbz' || part === 'jzczhz' ? 'jz'
          : part === 'zcam' || part === 'surround' || part === 'dark-adapt' || part === 'hk-match' ? 'zcam'
            : part === 'cam16-vc' ? 'cam16vc'
              : part === 'hct-vc' ? 'hctvc'
                : part === 'lut-kodak' ? 'lut-kodak' : part.startsWith('lut-') ? 'lut' : part;
    const grp = [bankKey, unit];
    map.set(cls, grp);
    const extra = typeof more === 'function' ? (css ? more(css, prefix) : []) : more;
    if (Array.isArray(extra)) for (const c of extra) if (c !== 'current' && !map.has(prefix + c)) map.set(prefix + c, grp);
  }
  return map;
}

const head = (name, what) => `/* ${name}: ${what}. */`;

// Assemble raw (pre-fold, pre-bank) chunks for ONE bundle in total isolation.
function rawBundleEntries(name, { mapping = minde, gradientMapper = null, coreCtx = null } = {}) {
  const core = coreCtx ?? coreParts({ mapping, pool: evalPool() });
  if (name === 'core') {
    return {
      entries: [
        ['k', core.coreCss],
        pipePart(),
        pipeV2Part(),
        hwTargetFitPart({ cls: '.target-fit', sharedGuard: true }),
        hwGamutCheckPart({ cls: '.check' }),
        hwChromaBoostPart({ cls: '.chroma-boost' }),
        adaptPart({ sharedGuard: true }),
        ['kv', kelvinPart()],
        ['sm', core.spacesSmallCss.join('\n')],
      ],
      afterBank: null,
    };
  }
  if (name === 'spaces') {
    return {
      entries: [
        head('spaces', '.okhsl, .okhsv, .okhsl-from, .device-cmyk, .icc-cmyk, .relight, 3D LUTs, HDR and ZCAM'),
        `${PROP_OUT}\n${SHARED_CURRENT_CSS}`,
        ['of', `${okhslPart()}\n${okhsvPart()}\n${okhslFromPart()}`],
        ['cm', cmykPart()],
        ['ic', iccCmykPart()],
        ['rl', relightPart({ sharedGuard: true })],
        ['lt', `${lutFilmicPart({ sharedGuard: true })}\n${lutCinePart()}\n${lutKodakPart()}`],
        ['rc', rec2100Part({ sharedPq: true })],
        ['hs', hdrSpacesPart()],
        ['hc', hdrColorPart()],
        ['bt', bt2390PqPart()],
        ['ht', hdrTonePart({ sharedGuard: true })],
        ['zc', `${zcamPart({ sharedGuardSelectors: '.zcam, .surround, .dark-adapt, .hk-match, .cam16-vc, .hdr-tone, .relight, .lut-filmic, .lut-cine, .lut-cine-65, .lut-kodak' })}\n${cam16VcPart({ emitModifiers: false })}`],
      ],
      afterBank: null,
    };
  }
  if (name === 'mix') {
    return {
      entries: [
        head('mix', '.color-mix, .color-interpolate, .color-layers, .fit-gradient, .palette-step, .hct and .cam16-fit'),
        ['mx', mixPart()],
        ['pt', paintPart()],
        ['sc', colorInterpolatePart()],
        ['ly', layersPart()],
        ['fg', stopsPart(core.m, gradientMapper)],
        ['pl', core.paletteCss],
        ['hg', hctGamutTransformPart()],
        ['uc', cam16FitPart()],
      ],
      afterBank: null,
    };
  }
  if (name === 'analysis') {
    return {
      entries: [
        head('analysis', '.minde-3d, .ciede2000-fit, .color-extract, .extract-24 and .delta-e'),
        PROP_OUT,
        ['m3', minde3dPart({ sharedGuard: true })],
        ['c2', ciede2000FitPart({ sharedGuardSelectors: '.minde-3d, .ciede2000-fit' })],
        ['pu', paintUnmixPart()],
        ['de', deltaEPart()],
        extract24Part(),
        ['ex', extractPart()],
      ],
      afterBank: null,
    };
  }
  if (name === 'contrast') {
    const apcaSolved = apcaSolveParts({ includeCvd: false });
    return {
      entries: [
        head('contrast', '.readable-text, .contrast-color, .contrast-score, .apca-text, .wcag-cvd, .brand-repair, .theme-solve, .cvd-sim, .daltonize, .crisp, .palette-solve, .system and .ramp'),
        PROP_OUT,
        ['rt', readableTextPart()],
        ['cc', contrastColor()],
        readableTextBgPart(),
        cvdSimPart({ shared: false }),
        daltonizePart(),
        crispPart(),
        ['cs', contrastScorePart()],
        apcaSolved.sharedCss,
        ['sv', [apcaSolved.ap, apcaSolved.wc, apcaSolved.br, apcaSolved.th].join('\n')],
        ['ps', paletteSolvePart()],
        ['ds', designSystemPart()],
        ['rm', rampPart()],
      ],
      afterBank: null,
    };
  }
  if (name === 'spectral') {
    return {
      entries: [
        head('spectral', '.spectral-mix, .spectral-31 and .soft-proof'),
        PROP_OUT,
        spectralMixPart(),
        ['s3', [spectral31Part(), spectral31PresetsPart(), spectralThinFilmPart(), spectralFluorescePart()].join('\n')],
        ['sp', `${softProofPart({ includeProfiles: true, demote: false })}\n${softProofAlarmPart()}\n${softProofEcgPart()}`],
      ],
      afterBank: null,
    };
  }
  throw new Error(`Unknown bundle: ${name}`);
}

// Compile ONE bundle's raw pre-shipped CSS in complete isolation (zero reads from any other bundle).
export function bundleRaw(name, { mapping = minde, gradientMapper = null, barriers = DEFAULT_BARRIERS, coreCtx = null } = {}) {
  const { entries, afterBank } = rawBundleEntries(name, { mapping, gradientMapper, coreCtx });
  const textOf = (t) => (Array.isArray(t) ? t[1] : t);
  const bundleWhole = entries.map(textOf).join('\n');
  const fold = PLAIN ? (css) => css : (css, prefix) => {
    const ml = prefix === 'ex_' ? 100 : (name === 'contrast' || prefix === 'ht_') ? 250 : 400;
    return share(across(nest(css, bundleWhole).css, { prefix, minLength: ml, scope: ['k_', 'rt_', 'fg_', 'cc_', 'of_', 'hc_', 'ex_', 'pl_'].includes(prefix) }).css, { prefix, minLength: ml }).css
      .replaceAll('--_s-', '--gamut--s-').replaceAll('--_x-', '--gamut--x-');
  };
  const flat = entries.map((t) => (Array.isArray(t) ? fold(t[1], `${t[0]}_`) : t));
  let applyBank = (s) => s;
  if (!PLAIN) {
    const OUT_GROUP = Object.fromEntries(exclusiveGroupsFor(flat.join('\n'), ''));
    const pin = (n) => !n.startsWith('--gamut--') || PINNED_BANK_EXACT.has(n) || isFixedAbi(n);
    const keepBarrier = (n) => pin(n) || PINNED_BARRIER_EXACT.has(n)
      || /^--gamut--lk-s0[rgb]$/.test(n)
      || n === '--gamut--jh-sh'
      || /^--gamut--ov-[pq]$/.test(n) || /^--gamut--ic-[cmy]$/.test(n)
      || /^--gamut--o-(cb|cusp|pm|qm)$/.test(n) || n === '--gamut--ok-hc'
      || /^--gamut--cc-(b|t|s0)$/.test(n)
      || /^--gamut--ap-(pole|bound0|t0)$/.test(n)
      || /^--gamut--wc-(b[01]|off)$/.test(n)
      || /^--gamut--br-pole$/.test(n)
      || /^--gamut--th-pole$/.test(n)
      || /^--gamut--(c|uc-)(p1|ut|e\d|t\d|w[1-4]|wt3|f\d)$/.test(n)
      || /^--gamut--p(?:i|y|rt|W[12]|k0|y[24]|c0k|c1m|cn|d1[0my]|d2[0cmy])$/.test(n)
      || /^--gamut--(c16-v[12]|hv-s[012])$/.test(n)
      || /^--gamut--pt-(csum|n\d)$/.test(n)
      || /^--gamut--(s31-k[ab]|fl-el)$/.test(n);
    if (barriers) {
      const SEP = '\n/*__GAMUT_CHUNK_SEP__*/\n';
      const dem = demoteBarriers(flat.join(SEP), { ...barriers, pin: keepBarrier, groups: OUT_GROUP });
      const prom = promoteHotBarriers(dem.css, { minWastedUs: 25, maxPromote: 16, freeBankOnly: true, groups: OUT_GROUP, skip: (n) => /^--gamut--c(?!p1$|e[1-4]$|t[2-4]$)/.test(n) });
      const partsAfter = prom.css.split(SEP);
      if (partsAfter.length === flat.length) for (let i = 0; i < flat.length; i++) flat[i] = partsAfter[i];
    }
    const banked = bankFixedAbi(flat, { groups: OUT_GROUP, tag: BUNDLE_TAG[name], pin });
    applyBank = banked.apply;
    for (let i = 0; i < flat.length; i++) flat[i] = banked.chunks[i];
    if (banked.propsCss) flat[0] = `${banked.propsCss}\n${flat[0]}`;
  }
  if (afterBank) afterBank(flat, applyBank);
  const seenProp = new Set();
  const seenMediaProp = new Set();
  const dedupProps = (t) => t
    .replace(/^@media\s*\([^)]*\)\s*\{\s*@property\s+(--[\w-]+)\s*\{[^}]*\}\s*\}\n?/gm, (m0) => {
      const k = m0.replace(/\s+/g, ' ').trim();
      return seenMediaProp.has(k) ? '' : (seenMediaProp.add(k), m0);
    })
    .replace(/^@property\s+(--[\w-]+)\s*\{[^}]*\}\n?/gm, (m0, n) => (seenProp.has(n) ? '' : (seenProp.add(n), m0)));
  return flat.map(dedupProps).join('\n');
}

export function buildBundle(name, { mapping = minde, gradientMapper = null, barriers = DEFAULT_BARRIERS, final = {}, coreCtx = null } = {}) {
  const raw = bundleRaw(name, { mapping, gradientMapper, barriers, coreCtx });
  const tag = BUNDLE_TAG[name];
  return shipSheet(raw, {
    plain: PLAIN,
    classPrefix: CLASS_PREFIX,
    final,
    defaultLink: FINAL.link,
    outPrefix: `--gamut--${tag}`,
    pin: isFixedAbi,
    poolPrefix: `--gamut--${tag}g`,
    banner: formatBundleBanner(name),
    exclusiveGroupsFor,
  });
}

export function buildBundles({ mapping = minde, gradientMapper = null, barriers = DEFAULT_BARRIERS, final = {} } = {}) {
  const out = {};
  for (const [name, { file }] of Object.entries(BUNDLES)) {
    out[file] = buildBundle(name, { mapping, gradientMapper, barriers, final });
  }
  return out;
}

export function composeAll(bundleSheets) {
  return composeAllFromBundles(bundleSheets, postcss, ALL_BANNER);
}

export const MODULES = Object.keys(BUNDLES).filter((k) => k !== 'core');

export function sheets({ mapping = minde, gradientMapper = null, barriers = DEFAULT_BARRIERS } = {}) {
  const pool = evalPool();
  const coreCtx = coreParts({ mapping, pool });
  const rawByBundle = Object.fromEntries(Object.keys(BUNDLES).map((k) => [k, bundleRaw(k, { mapping, gradientMapper, barriers, coreCtx })]));
  const functions = compileFunctionsBundle({ coreFnCss: coreCtx.fnCss, gradientMapper, pool, FUNCTIONS });
  return {
    core: rawByBundle.core,
    modules: Object.fromEntries(MODULES.map((k) => [k, [rawByBundle[k]]])),
    functions,
    cstar: coreCtx.m.cstar ?? null,
  };
}

export function sheet(options) {
  const { core, modules } = sheets(options);
  return [core, ...MODULES.map((k) => modules[k].join('\n'))].join('\n');
}
export function functionsSheet(options) { return sheets(options).functions; }

export const CLASS_PREFIX = 'gamut-';
const PLAIN = process.argv.includes('--plain');
export const FINAL = { link: { color: true, union: true, fold: false, pool: 'fresh', minStage: 300, minGain: 100 } };

export function shippedFunctions(fnCss = functionsSheet(), opts = {}) {
  return shipFunctions(fnCss, { plain: PLAIN, ...opts });
}

export function shipped(css, { final = {}, fnCss, includeFunctions = false } = {}) {
  if (css === undefined && !PLAIN && !includeFunctions && !fnCss && Object.keys(final).length === 0) {
    return composeAll(buildBundles());
  }
  if (css === undefined) {
    const s = sheets();
    css = [s.core, ...MODULES.map((k) => s.modules[k].join('\n'))].join('\n');
    if (fnCss === undefined) fnCss = includeFunctions ? s.functions : '';
  }
  return shipSheet(css, { plain: PLAIN, classPrefix: CLASS_PREFIX, final, defaultLink: FINAL.link, fnCss, exclusiveGroupsFor });
}

export function shippedFnSheet(fnCss, { rawCss } = {}) {
  let fnSrc = fnCss, raw = rawCss;
  if (fnSrc === undefined) {
    const pool = evalPool();
    const coreCtx = coreParts({ pool });
    fnSrc = compileFunctionsBundle({ coreFnCss: coreCtx.fnCss, gradientMapper: null, pool, FUNCTIONS });
  }
  if (raw === undefined) {
    raw = composeAll(buildBundles());
  }
  const bodyRegs = new Set([...raw.matchAll(/@property\s+(--[\w-]+)/g)].map((m) => m[1]));
  return formatFnSheet(shippedFunctions(fnSrc, { bodyRegs }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (PLAIN) {
    const css = shipped(), to = new URL('../gen/gamutant.plain.css', import.meta.url);
    mkdirSync(new URL('.', to), { recursive: true });
    writeFileSync(to, css);
    console.log(`gen/gamutant.plain.css ${css.length}`);
    process.exit(0);
  }
  const bundleSheets = buildBundles();
  for (const [file, text] of Object.entries(bundleSheets)) {
    const outUrl = new URL(`../${file}`, import.meta.url);
    mkdirSync(new URL('.', outUrl), { recursive: true });
    writeFileSync(outUrl, text);
    console.log(`${file} ${text.length}`);
  }
  const allCss = composeAll(bundleSheets);
  const allOutUrl = new URL(`../${ALL}`, import.meta.url);
  mkdirSync(new URL('.', allOutUrl), { recursive: true });
  writeFileSync(allOutUrl, allCss);
  console.log(`${ALL} ${allCss.length}`);
  const fnSheet = shippedFnSheet(undefined, { rawCss: allCss });
  const fnOutUrl = new URL(`../${FN_SHEET}`, import.meta.url);
  mkdirSync(new URL('.', fnOutUrl), { recursive: true });
  writeFileSync(fnOutUrl, fnSheet);
  console.log(`${FN_SHEET} ${fnSheet.length}`);
  const fj = new URL('../test/data/functions.json', import.meta.url);
  mkdirSync(new URL('.', fj), { recursive: true });
  writeFileSync(fj, JSON.stringify(FUNCTIONS.map(({ cls, args, out, container, number }) => ({ cls, args, out, container, number })), null, 1) + '\n');
}
