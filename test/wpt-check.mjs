// Writes test/wpt/ with test/wpt.mjs (the folder is build output, not tracked), then runs it as reftests, the way WPT's runner does: each test and its reference (the
// filled green square) screenshot at 800 x 600 in Chrome, WebKit and Firefox, and compared pixel for pixel; a test
// passes when no pixel differs.
// Usage: node test/wpt-check.mjs [folder=test/wpt]
import { readdirSync, existsSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import { launch, need, pick, runEngines, adaptiveBudget } from './engines.mjs';
const { PNG } = need('pngjs');
const here = path.dirname(fileURLToPath(import.meta.url));

if (!process.argv[2] && existsSync(path.join(here, 'wpt.mjs'))) execFileSync(process.execPath, [path.join(here, 'wpt.mjs')], { stdio: 'ignore' });
const folder=process.argv.slice(2).find(x=>!x.startsWith('--'));
const WPT = path.resolve(folder ?? path.join(here, 'wpt'));
const only=process.argv.find(x=>x.startsWith('--only='))?.slice(7).split(',');
const base = `${pathToFileURL(WPT)}/`; // local files: the shared server has hung under WebKit
const files = readdirSync(WPT).filter((f) => f.endsWith('.html') && !f.startsWith('ref-') && !f.startsWith('control-invalid') && f !== 'index.html' && (!only || only.some(p=>f.startsWith(p)))).sort();
const rows = await runEngines(pick(), async (e) => {
  const [name] = e;
  const b = await launch(e), ctx = await b.newContext({ viewport: { width: 420, height: 180 } }), p = await ctx.newPage();
  const control = path.join(WPT, `control-invalid-${name.toLowerCase()}.html`);
  try {
    const shot = async (f) => { await p.goto(base + f); return PNG.sync.read(await p.screenshot()); };
    const ref = await shot('ref-filled-green-100px-square.html');
    const bad = [];
    for (const f of files) {
      const source=readFileSync(path.join(WPT,f),'utf8');
      const fuzzy=source.match(/name="fuzzy" content="maxDifference=0-(\d+);totalPixels=0-(\d+)"/);
      const match=source.match(/<link rel="match" href="([^"]+)"/)[1];
      const target=match==='ref-filled-green-100px-square.html'?ref:await shot(match);
      const img = await shot(f);
      if (img.data.equals(target.data)) continue;
      let diff = 0, max = 0;
      for (let i = 0; i < img.data.length; i += 4) {
        const d = Math.max(Math.abs(img.data[i] - target.data[i]), Math.abs(img.data[i + 1] - target.data[i + 1]), Math.abs(img.data[i + 2] - target.data[i + 2]));
        if (d) { diff++; if (d > max) max = d; }
      }
      if (diff && !(fuzzy && max<=+fuzzy[1] && diff<=+fuzzy[2])) bad.push(`${f} (${diff} pixels, up to ${max})`);
    }
    // a control: the first test with its check made invalid must not match (an assertion that doesn't compute fails)
    writeFileSync(control, readFileSync(path.join(WPT, 'alpha-001.html'), 'utf8').replace('</style>', '.sq { --ok: var(--gamut-no-such-property) !important; }\n</style>'));
    const img = await shot(path.basename(control));
    const caught = !img.data.equals(ref.data) && img.data.some((v, i) => i % 4 < 3 && v !== ref.data[i]);
    return {
      failed: bad.length > 0 || !caught,
      line: `${name}: ${files.length - bad.length} of ${files.length} reftests match their references${bad.length ? `; fail: ${bad.slice(0, 10).join(', ')}` : ''}; a test whose check doesn't compute ${caught ? 'fails, as it should' : 'PASSES: FAIL'}`,
    };
  } finally {
    rmSync(control, { force: true });
    await ctx.close().catch(() => {});
    await b.close();
  }
}, { parallel: adaptiveBudget().parallel });
for (const r of rows) console.log(r.line);
process.exit(rows.some((r) => r.failed) ? 1 : 0);
