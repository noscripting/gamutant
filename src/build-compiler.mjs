// Package the build-time compiler into tree-shakeable ESM subpath entries plus a thin index.mjs barrel.
// All exports are explicitly curated (zero `export *` leaks) and optional parser peer dependencies are loaded lazily
// so importing `gamutant.css/compiler` or any zero-dep subpath succeeds with zero installed node_modules.
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { build } from 'esbuild';
import { fileURLToPath, pathToFileURL } from 'node:url';

const dir = fileURLToPath(new URL('..', import.meta.url));
const srcDir = ['modules', 'src/modules', 'build/modules']
  .map((p) => resolve(dir, p, '..'))
  .find((d) => existsSync(resolve(d, 'modules'))) ?? dir;
const syntaxEntry = existsSync(resolve(srcDir, 'scripts/syntax.mjs')) ? './scripts/syntax.mjs' : './syntax.mjs';

export const COMPILER_EXPORTS = {
  syntax: ['compileSyntax', 'SYNTAX_FUNCTIONS'],
  sheet: ['compileSheet', 'trimSheet', 'linkSheet', 'demoteBarriers', 'promoteHotBarriers', 'FUNCTION_PARTS', 'CLASS_PARTS', 'compileShapeExtract'],
  icc: ['compileIccProfile', 'proofIccProfile', 'compileCubeLut', 'compileLiveCubeLut', 'parseCube', 'evalCubeTetra'],
  spectral: ['compileSpectral', 'compileSpectral1nm', 'compileSpectralPresets'],
  font: ['compilePaletteLutFont', 'compilePaletteGridFont', 'compileFontSolver', 'FONT_SOLVER_PRESETS', 'FONT_SOLVER_ND_PRESETS'],
  shaders: ['cssShadersCss', 'cssMatrixMarkup', 'livePixelShadersCss', 'adaptiveGlassMarkup', 'chromaticGlassMarkup', 'liveLinearMatrixMarkup', 'liveAgxMarkup', 'liveFilmicMarkup', 'liveZebraMarkup', 'liveSoftproofMarkup', 'liveOogMarkup', 'liveIreMarkup', 'liveSplitMarkup', 'liveShaderDaltonizeMarkup', 'compileLiveLut', 'LIVE_LUT_PRESETS', 'compileImageDiff', 'IMAGE_DIFF_PALETTE', 'filtersSvg', 'filtersCss'],
  vite: ['gamutantVite'],
  postcss: ['gamutantPostcss'],
};

const ENTRIES = {
  'fit-call': `export { STEPS, hwFitMinde, fitData, fitTagOf, emitFitGroup, emitFitTagSetup } from './modules/fit-call.mjs';`,
  specialize: `export { fixedCall, fixedBundle, adaptationChains, boundedProducer } from './modules/specialize.mjs';`,
  'native-color': `export { nativeColor, inlineOpaqueHue, inlineAlphaHue } from './modules/native-color.mjs';`,
  'path-fold': `export { compilePaths, pressSurfaces } from './modules/path-fold.mjs';`,
  syntax: [
    `export { compile as compileSyntax, FUNCTIONS as SYNTAX_FUNCTIONS } from '${syntaxEntry}';`,
  ].join('\n'),
  sheet: [
    `export { compileSheet, trimSheet, FUNCTION_PARTS, CLASS_PARTS } from './modules/sheet-compiler.mjs';`,
    `export { linkSheet, demoteBarriers, promoteHotBarriers } from './modules/css-linker.mjs';`,
    `export { compileShapeExtract } from './modules/shape-extract.mjs';`,
  ].join('\n'),
  icc: [
    `export { compileIccProfile, proofIccProfile, compileCubeLut, parseCube, evalCubeTetra } from './modules/icc-compiler.mjs';`,
    `export { compileLiveCubeLut } from './modules/lut.mjs';`,
  ].join('\n'),
  spectral: [
    `export { compileSpectral, compileSpectral1nm, compileSpectralPresets } from './modules/spectral.mjs';`,
  ].join('\n'),
  font: [
    `export { compilePaletteLutFont, compilePaletteGridFont } from './modules/palette-lut-font.mjs';`,
    `export { compileFontSolver, FONT_SOLVER_PRESETS, FONT_SOLVER_ND_PRESETS } from './modules/font-solver.mjs';`,
  ].join('\n'),
  shaders: [
    `export { cssShadersCss, cssMatrixMarkup } from './modules/css-shaders.mjs';`,
    `export { livePixelShadersCss, adaptiveGlassMarkup, chromaticGlassMarkup, liveLinearMatrixMarkup, liveAgxMarkup, liveFilmicMarkup, liveZebraMarkup, liveSoftproofMarkup, liveOogMarkup, liveIreMarkup, liveSplitMarkup, liveShaderDaltonizeMarkup } from './modules/live-pixel-shaders.mjs';`,
    `export { compileLiveLut, LIVE_LUT_PRESETS } from './modules/live-lut.mjs';`,
    `export { compileImageDiff, IMAGE_DIFF_PALETTE } from './modules/image-diff.mjs';`,
    `export { filtersSvg, filtersCss } from './modules/filters-kit.mjs';`,
  ].join('\n'),
  vite: [
    `export { gamutantVite } from './modules/vite-plugin.mjs';`,
  ].join('\n'),
  postcss: [
    `export { gamutantPostcss } from './modules/postcss-plugin.mjs';`,
  ].join('\n'),
  'static-fold': [
    `export { toXYZMatrix, toLinearMatrix, spectralWeights, CSS4_NAMED, PROFILE_TARGETS, paletteYellow, isStaticColor, fixedEndpoints, systemSeed, tryStaticFold, tryProfileFold } from './modules/static-fold.mjs';`,
  ].join('\n'),
};

const INDEX_BARREL = Object.entries(COMPILER_EXPORTS)
  .map(([k, names]) => `export { ${names.join(', ')} } from './${k}.mjs';`)
  .join('\n') + '\n';

const CSSTOOLS_TOKEN_TYPE = {
  Comment: 'comment', AtKeyword: 'at-keyword-token', BadString: 'bad-string-token', BadURL: 'bad-url-token',
  CDC: 'CDC-token', CDO: 'CDO-token', Colon: 'colon-token', Comma: 'comma-token', Delim: 'delim-token',
  Dimension: 'dimension-token', EOF: 'EOF-token', Function: 'function-token', Hash: 'hash-token',
  Ident: 'ident-token', Number: 'number-token', Percentage: 'percentage-token', Semicolon: 'semicolon-token',
  String: 'string-token', URL: 'url-token', Whitespace: 'whitespace-token', OpenParen: '(-token',
  CloseParen: ')-token', OpenSquare: '[-token', CloseSquare: ']-token', OpenCurly: '{-token',
  CloseCurly: '}-token', UnicodeRange: 'unicode-range-token',
};

function lazyPeerModule(pkg) {
  const loader = `import { createRequire } from 'node:module';
const __req = createRequire(import.meta.url);
let __mod;
function __load() {
  if (__mod !== undefined) return __mod;
  try { return (__mod = __req(${JSON.stringify(pkg)})); } catch (err) {
    throw new Error(${JSON.stringify(`gamutant.css: install optional peer dependency '${pkg}' to use CSS/HTML compilation APIs.`)}, { cause: err });
  }
}`;
  if (pkg === '@csstools/css-tokenizer') {
    return `${loader}
export const TokenType = ${JSON.stringify(CSSTOOLS_TOKEN_TYPE)};
export const tokenize = (...args) => __load().tokenize(...args);
`;
  }
  if (pkg === 'htmlparser2') {
    return `${loader}
export const parseDocument = (...args) => __load().parseDocument(...args);
`;
  }
  if (pkg === 'css-select') {
    return `${loader}
export const selectOne = (...args) => __load().selectOne(...args);
export const compile = (...args) => __load().compile(...args);
`;
  }
  // Callable default export with static methods (postcss, postcss-selector-parser)
  return `${loader}
const __proxy = new Proxy(function () {}, {
  apply(_t, thisArg, args) { const m = __load(); const fn = m.default ?? m; return Reflect.apply(fn, thisArg, args); },
  construct(_t, args, newTarget) { const m = __load(); const fn = m.default ?? m; return Reflect.construct(fn, args, newTarget); },
  get(_t, prop) { const m = __load(); const target = m.default ?? m; const v = target[prop] ?? m[prop]; return typeof v === 'function' ? v.bind(target) : v; },
});
export default __proxy;
`;
}

function readCustomReaderParts(syntaxPath) {
  const src = readFileSync(syntaxPath, 'utf8');
  const m = src.match(/const REGISTRY_OVERRIDES\s*=\s*\{([\s\S]*?)\n\};/);
  if (!m) throw new Error(`build-compiler: REGISTRY_OVERRIDES not found in ${syntaxPath}`);
  const out = new Set(['fit-screen', 'fit-gradient']);
  for (const line of m[1].split('\n')) {
    const k = /^\s*(?:'([^']+)'|([a-z0-9-]+))\s*:\s*\{(.*)$/.exec(line);
    if (k && /\b(?:read|custom)\s*:/.test(k[3])) out.add(k[1] ?? k[2]);
  }
  return out;
}

export async function compilerBundles({ metafile = false } = {}) {
  const { REGISTRY } = await import(pathToFileURL(resolve(srcDir, 'registry.mjs')).href);
  const CUSTOM_READER_PARTS = readCustomReaderParts(resolve(srcDir, syntaxEntry));
  const projectedRegistry = REGISTRY.map(({ part, fn }) => {
    if (!fn) return { part };
    const slim = {};
    // Omit args for parts that supply a custom reader, and strip unused `: default` suffixes.
    if (!CUSTOM_READER_PARTS.has(part) && fn.args) {
      slim.args = fn.args.map((raw) => raw.split(':')[0].trim());
    }
    if (fn.out) slim.out = fn.out;
    if (fn.drop) slim.drop = fn.drop;
    return { part, fn: slim };
  });
  const entryPoints = Object.fromEntries(Object.keys(ENTRIES).map((k) => [k, `virtual-entry:${k}`]));
  const result = await build({
    absWorkingDir: dir,
    entryPoints,
    outdir: resolve(dir, 'dist/compiler'),
    entryNames: '[name]',
    chunkNames: 'chunk-[hash]',
    outExtension: { '.js': '.mjs' },
    bundle: true,
    splitting: true,
    metafile,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    minify: true,
    packages: 'external',
    plugins: [{
      name: 'library-imports',
      setup(builder) {
        builder.onResolve({ filter: /^virtual-entry:/ }, (args) => ({ path: args.path.slice('virtual-entry:'.length), namespace: 'virtual-entry' }));
        builder.onLoad({ filter: /.*/, namespace: 'virtual-entry' }, (args) => ({ contents: ENTRIES[args.path], loader: 'js', resolveDir: srcDir }));
        builder.onResolve({ filter: /(?:^|\/)registry\.mjs$/ }, () => ({ path: 'projected-registry', namespace: 'projected-registry', sideEffects: false }));
        builder.onLoad({ filter: /.*/, namespace: 'projected-registry' }, () => ({
          contents: `export const REGISTRY = ${JSON.stringify(projectedRegistry)};\n`,
          loader: 'js',
          resolveDir: srcDir,
        }));
        builder.onResolve({ filter: /^(?:postcss|postcss-selector-parser|@csstools\/css-tokenizer|htmlparser2|css-select)$/ }, (args) => ({
          path: args.path, namespace: 'lazy-peer', sideEffects: false,
        }));
        builder.onLoad({ filter: /.*/, namespace: 'lazy-peer' }, (args) => ({
          contents: lazyPeerModule(args.path), loader: 'js', resolveDir: srcDir,
        }));
        builder.onResolve({ filter: /(?:^|\/)engines\.mjs$/ }, () => ({ path: 'stub-engines', namespace: 'stub', sideEffects: false }));
        builder.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ contents: "export const pick = () => []; export const launch = async () => {}; export const open = launch; export const runEngines = async () => []; export const need = () => { throw new Error('unused'); };" }));
        builder.onResolve({ filter: /(?:^|\/)playwright\.mjs$/ }, () => ({ path: 'stub-playwright', namespace: 'stub-pw', sideEffects: false }));
        builder.onLoad({ filter: /.*/, namespace: 'stub-pw' }, () => ({ contents: "export const need = () => { throw new Error('unused'); }; export const where = () => null; export const CHROME = null; export const FIREFOX = null; export const CHROME_VERSION = ''; export const FIREFOX_VERSION = ''; export default {};" }));
        builder.onResolve({ filter: /^\./ }, (args) => ({ path: resolve(args.resolveDir, args.path), sideEffects: false }));

        const libPrefix = ['librar', 'ies/'].join('');
        const libPathRe = new RegExp(`(['"])${libPrefix}[^'"]+\\1`, 'g');
        builder.onLoad({ filter: /\.mjs$/ }, (args) => {
          let text = readFileSync(args.path, 'utf8');
          const baseDir = dirname(args.path);
          let changed = false;

          // 1. Disable CLI main guards so esbuild dead-code-eliminates CLI blocks, --self-test runners, and dynamic CLI imports.
          const strippedCli = text
            .replace(/process\.argv\[1\]\s*&&\s*import\.meta\.url\s*===\s*pathToFileURL\(\s*process\.argv\[1\]\s*\)\.href/g, 'false')
            .replace(/const\s+isMain\s*=\s*false;\s*\n\s*if\s*\(\s*isMain\b/g, 'if (false');
          if (strippedCli !== text) { text = strippedCli; changed = true; }

          // 1b. Strip browser-only CLI tail and supportedIn() from css-deps.mjs so zero dynamic engines.mjs chunks emit.
          if (args.path.endsWith('/css-deps.mjs')) {
            const cutCli = text.indexOf('\nif (false) {\n');
            if (cutCli >= 0) { text = `${text.slice(0, cutCli)}\n`; changed = true; }
            const noSupportedIn = text.replace(/export async function supportedIn\([\s\S]*?\n  return \(e, c\) => m\.get\(e\)\?\.get\(c\) \?\? true; \}/, '');
            if (noSupportedIn !== text) { text = noSupportedIn; changed = true; }
          }

          // 2. Route eager require()/need() parser loaders through lazy-peer ESM proxies so 0 peers load at import time.
          if (/const load = async \(name\) => \{/.test(text) && text.includes('@csstools/css-tokenizer')) {
            const staticLoader = text.replace(
              /const require = createRequire\(import\.meta\.url\);\nconst load = async \(name\) => \{[\s\S]*?\nconst \{ tokenize, TokenType: T \} = await load\('@csstools\/css-tokenizer'\);/,
              "import postcss from 'postcss';\nimport selectorParser from 'postcss-selector-parser';\nimport { tokenize, TokenType as T } from '@csstools/css-tokenizer';",
            );
            if (staticLoader !== text) { text = staticLoader; changed = true; }
          }
          if (text.includes("need('htmlparser2')") || text.includes("need('postcss-selector-parser')")) {
            text = text
              .replace("const { parseDocument } = need('htmlparser2');", "import { parseDocument } from 'htmlparser2';")
              .replace("const { selectOne, compile } = need('css-select');", "import { selectOne, compile } from 'css-select';")
              .replace("const selectorParser = need('postcss-selector-parser');", "import selectorParser from 'postcss-selector-parser';");
            changed = true;
          }
          if (text.includes("const postcss = req('postcss'), selectorParser = req('postcss-selector-parser');")) {
            text = text.replace(
              "const postcss = req('postcss'), selectorParser = req('postcss-selector-parser');",
              "import postcss from 'postcss';\nimport selectorParser from 'postcss-selector-parser';",
            );
            changed = true;
          }

          // 2b. Scrub internal source paths and internal library prefixes when bundling helper code into standalone compiler/.
          if (text.includes(libPrefix)) {
            const scrubbed = text.replace(libPathRe, '$1$1');
            if (scrubbed !== text) { text = scrubbed; changed = true; }
          }
          const internalFilterTag = ['filter', 'css:'].join('');
          const factsPrefix = ['fac', 'ts/'].join('');
          if (text.includes(internalFilterTag) || text.includes(factsPrefix)) {
            const scrubbed = text
              .replaceAll(internalFilterTag, 'gamutant:')
              .replace(new RegExp(`\\s*\\(${factsPrefix}[^)]+\\)`, 'g'), '')
              .replace(new RegExp(`${factsPrefix}[a-z0-9_/-]+\\.mjs`, 'g'), '');
            if (scrubbed !== text) { text = scrubbed; changed = true; }
          }

          // 3. Inline static .csv / .json data reads so compiler/*.mjs are self-contained without lab data files.
          // Strip test-only `reference` blobs from kodak-root-ridge.json and round to 10 sig digits (0-byte output diff).
          if (/\.(?:csv|json)['"]/.test(text)) {
            const roundSig = (v, sig) => (typeof v === 'number'
              ? Number(v.toPrecision(sig))
              : Array.isArray(v) ? v.map((x) => roundSig(x, sig))
              : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, roundSig(x, sig)]))
              : v);
            text = text.replace(
              /readFileSync\(\s*new URL\(\s*(['"])([^'"]+\.(?:csv|json))\1\s*,\s*import\.meta\.url\s*\)\s*,\s*['"]utf8['"]\s*\)/g,
              (full, _q, rel) => {
                const target = resolve(baseDir, rel);
                if (!existsSync(target)) return full;
                changed = true;
                let raw = readFileSync(target, 'utf8');
                if (rel.endsWith('kodak-root-ridge.json')) {
                  const { reference: _drop, ...slim } = JSON.parse(raw);
                  raw = JSON.stringify(roundSig(slim, 10));
                } else if (args.path.endsWith('/spectral.mjs') && rel.endsWith('cie1931-2deg.csv')) {
                  // spectral.mjs filters 380..780 nm and emits (v * 100000).toPrecision(4): pre-quantizing gives 0-byte diff.
                  raw = raw.trim().split('\n')
                    .map((r) => r.split(',').map(Number))
                    .filter(([nm]) => nm >= 380 && nm <= 780)
                    .map(([nm, x, y, z]) => `${nm},${[x, y, z].map((v) => (v === 0 ? '0' : Number((v * 100000).toPrecision(4)) / 100000)).join(',')}`)
                    .join('\n');
                } else if (args.path.endsWith('/spectral.mjs') && rel.endsWith('illuminants.csv')) {
                  // spectral.mjs reads only the 81 5-nm rows (380..780) and normalizes/rounds to 4 sig digits.
                  const rows = raw.trim().split('\n').map((r) => r.split(','));
                  const slim = [rows[0].join(',')];
                  for (let i = 1; i < rows.length; i++) {
                    const nm = +rows[i][0];
                    if (nm >= 380 && nm <= 780 && nm % 5 === 0) {
                      slim.push(`${nm},${rows[i].slice(1).map((v) => Number((+v).toPrecision(6))).join(',')}`);
                    }
                  }
                  raw = slim.join('\n');
                }
                return JSON.stringify(raw);
              },
            );
            text = text.replace(
              /\bcsv\(\s*(['"])([^'"]+\.csv)\1\s*\)/g,
              (full, _q, rel) => {
                const target = resolve(baseDir, rel);
                if (!existsSync(target)) return full;
                changed = true;
                return `(${JSON.stringify(readFileSync(target, 'utf8'))}).trim().split('\\n').map((r) => r.split(','))`;
              },
            );
          }

          return changed ? { contents: text, loader: 'js', resolveDir: baseDir } : null;
        });
      },
    }],
    legalComments: 'none',
    write: false,
  });
  const out = { 'index.mjs': INDEX_BARREL };
  const banned = [
    ['browser harness', 'browser-harness stub'],
    ['stub-engines', 'engines stub'],
    ['stub-pw', 'playwright stub'],
    ['lintCssCaps', 'css-caps linter'],
    ['canonicalizeAtRules', 'brotli-opt helper'],
    [['filter', 'css:'].join(''), 'internal filter prefix'],
    [['librar', 'ies/'].join(''), 'internal monorepo path'],
  ];
  for (const f of result.outputFiles) {
    const name = basename(f.path);
    for (const [needle, label] of banned) {
      if (f.text.includes(needle)) throw new Error(`build-compiler: ${name} leaked ${label}`);
    }
    out[name] = f.text;
  }
  return metafile ? { files: out, metafile: result.metafile } : out;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const wantMeta = process.argv.includes('--metafile');
  const outDir = new URL('../dist/compiler/', import.meta.url);
  mkdirSync(outDir, { recursive: true });
  const built = await compilerBundles({ metafile: wantMeta });
  const bundles = wantMeta ? built.files : built;
  for (const old of readdirSync(outDir)) {
    if (old.endsWith('.mjs') && !(old in bundles)) rmSync(new URL(old, outDir));
  }
  for (const [name, text] of Object.entries(bundles)) {
    writeFileSync(new URL(name, outDir), text);
  }
  const summary = Object.entries(bundles).sort((a, b) => a[0].localeCompare(b[0])).map(([k, v]) => `${k} ${Buffer.byteLength(v)}`).join(', ');
  console.log(`dist/compiler/: ${Object.keys(bundles).length} files (${summary})`);
  if (wantMeta) {
    for (const [outFile, info] of Object.entries(built.metafile.outputs)) {
      if (info.bytes < 10000) continue;
      const top = Object.entries(info.inputs).sort((a, b) => b[1].bytesInOutput - a[1].bytesInOutput).slice(0, 8)
        .map(([k, v]) => `${k.replace(/^.*\/libraries\/gamutant\//, '')}:${v.bytesInOutput}`).join(', ');
      console.log(`  meta ${basename(outFile)} (${info.bytes} B): ${top}`);
    }
  }
}
