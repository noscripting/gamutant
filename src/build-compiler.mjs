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
  sheet: ['compileSheet', 'trimSheet', 'linkSheet', 'demoteBarriers'],
  icc: ['compileIccProfile', 'proofIccProfile', 'compileCubeLut', 'compileLiveCubeLut', 'parseCube', 'evalCubeTetra', 'compileLinearLut', 'compileHermiteLut'],
  spectral: ['compileSpectral', 'compileSpectral1nm', 'compileZcam', 'compileCvdPalette'],
  filters: ['filtersSvg', 'filtersCss', 'cssShadersCss', 'cssMatrixMarkup', 'compileLiveGrade', 'compileAffineLive', 'compileRelightLive', 'compileOklab14', 'compilePoisson14', 'compileSpatialCnn', 'compileWhtDenoise', 'compilePixelFeedback', 'compileRetinexAwb', 'compileSpatialGma'],
  ir: ['pipelineColor', 'compileColorMlp', 'compileListGradient', 'colorGraph', 'optimizeColorProgram', 'slpVectorize', 'fitMinimaxRational'],
};

export const EXPERIMENTAL_EXPORTS = [
  'compileGpuLut2d', 'compileGpuLut3d', 'compileGpuLut16Trilinear', 'compileContinuousGamutGradient',
  'compileIccFeImageLut', 'compileLuminanceMaskSvg', 'makeProceduralRampUri', 'compileBitplaneWalshCss',
  'compileBlueNoiseFilterSvg', 'compileSrgbHintSurfaceCss', 'compileLiveSvgFloodBus',
  'compileColorHardwareOps', 'compileOklabAddBus', 'compileLinearCuspLut', 'compileHwbSetSat',
  'compilePolarRotate', 'compileShapeColorAdc', 'compilePremulQuotient', 'compileApcaSemigroupSimd',
  'compileZeroFrameAdcColorLoop', 'compileLiveColorSpline', 'compileWidthKanBus', 'compileBarycentricColorMix',
  'compileComplexFieldAlu', 'compileSoftmaxAttention', 'compileSignedMarginKan', 'compileBicubicColorSurface',
  'compileComplexLinearAlu', 'compileClosedFormGma', 'compileShadowVectorAlu',
];

const ENTRIES = {
  syntax: [
    `export { compile as compileSyntax, FUNCTIONS as SYNTAX_FUNCTIONS } from '${syntaxEntry}';`,
  ].join('\n'),
  sheet: [
    `export { compileSheet, trimSheet } from './modules/sheet-compiler.mjs';`,
    `export { linkSheet, demoteBarriers } from './modules/css-linker.mjs';`,
  ].join('\n'),
  icc: [
    `export { compileIccProfile, proofIccProfile, compileCubeLut, parseCube, evalCubeTetra } from './modules/icc-compiler.mjs';`,
    `export { compileLiveCubeLut } from './modules/lut.mjs';`,
    `export { compileLinearLut } from './modules/linear-lut.mjs';`,
    `export { compileHermiteLut } from './modules/hermite-lut.mjs';`,
  ].join('\n'),
  spectral: [
    `export { compileSpectral, compileSpectral1nm } from './modules/spectral.mjs';`,
    `export { zcamV4Part as compileZcam } from './modules/zcam-v4.mjs';`,
    `export { compileCvdPalette } from './modules/cvd-palette.mjs';`,
  ].join('\n'),
  filters: [
    `export { filtersSvg, filtersCss } from './modules/filters-kit.mjs';`,
    `export { cssShadersCss, cssMatrixMarkup } from './modules/css-shaders.mjs';`,
    `export { compileLiveGrade, compileAffineLive, compileRelightLive } from './modules/live-grade-gpu.mjs';`,
    `export { compileOklab14 } from './modules/oklab-gpu.mjs';`,
    `export { compilePoisson14, compileSpatialCnn, compileWhtDenoise } from './modules/spatial-gpu.mjs';`,
    `export { compilePixelFeedback } from './modules/pixel-feedback.mjs';`,
    `export { compileRetinexAwb } from './modules/retinex-awb.mjs';`,
    `export { compileSpatialGma } from './modules/spatial-gma.mjs';`,
  ].join('\n'),
  ir: [
    `export { pipelineColor } from './modules/ir.mjs';`,
    `export { compileColorMlp } from './modules/css-mlp.mjs';`,
    `export { compileListGradient } from './modules/list-gradient.mjs';`,
    `export { colorGraph } from './modules/autodiff-color.mjs';`,
    `export { optimizeColorProgram } from './modules/egraph-opt.mjs';`,
    `export { slpVectorize } from './modules/slp-vectorize.mjs';`,
    `export { fitMinimaxRational } from './modules/minimax-rational.mjs';`,
  ].join('\n'),
  experimental: [
    `export { ${EXPERIMENTAL_EXPORTS.join(', ')} } from './modules/gpu-lut.mjs';`,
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

export async function compilerBundles() {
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
  return out;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const outDir = new URL('../dist/compiler/', import.meta.url);
  mkdirSync(outDir, { recursive: true });
  const bundles = await compilerBundles();
  for (const old of readdirSync(outDir)) {
    if (old.endsWith('.mjs') && !(old in bundles)) rmSync(new URL(old, outDir));
  }
  for (const [name, text] of Object.entries(bundles)) {
    writeFileSync(new URL(name, outDir), text);
  }
  const summary = Object.entries(bundles).sort((a, b) => a[0].localeCompare(b[0])).map(([k, v]) => `${k} ${Buffer.byteLength(v)}`).join(', ');
  console.log(`dist/compiler/: ${Object.keys(bundles).length} files (${summary})`);
}
