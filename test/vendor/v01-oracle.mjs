import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const REQ_STATUS = new Set(['PASS', 'FAIL', 'TIMEOUT', 'NOTRUN', 'PRECONDITION_FAILED']);
const validReqs = (reqs) => reqs === undefined || (reqs && typeof reqs === 'object' && !Array.isArray(reqs) &&
  Object.entries(reqs).every(([id, st]) => /^[A-Z]+\d+$/.test(id) && REQ_STATUS.has(st)));

// For local oracles, identify the exact check file and count only its browser assertions.
export function checkScores(url, name) {
  const engines = {};
  return {
    add(engine, version, passed, total, skips = [], reqs) {
      if (Object.hasOwn(engines, engine)) throw new Error('duplicate score for ' + engine);
      engines[engine] = reqs ? { version, passed, total, skips, reqs } : { version, passed, total, skips };
    },
    print(write = console.log) {
      if (!Object.keys(engines).length) return;
      const version = createHash('sha256').update(readFileSync(new URL(url))).digest('hex').slice(0, 12);
      write(oracleFooter({ name, version, engines }));
    },
  };
}

// Optional TAP comment, also usable by checks that do not use TAP. total includes skipped cases.
const prefix = '# oracle-v1 ';
const label = (s) => typeof s === 'string' && s.trim() && !/[\r\n\t]/.test(s);
function valid({ name, version, engines } = {}) {
  return label(name) && label(version) && engines && Object.keys(engines).length > 0 &&
    Object.entries(engines).every(([engine, r]) => ['Chrome', 'WebKit', 'Firefox'].includes(engine) &&
      label(r?.version) && Number.isSafeInteger(r.passed) && r.passed >= 0 &&
      Number.isSafeInteger(r.total) && r.total > 0 && Array.isArray(r.skips) &&
      r.skips.every((s) => label(s?.name) && label(s.reason)) && r.passed + r.skips.length <= r.total &&
      validReqs(r.reqs));
}

export function oracleFooter(result) {
  if (!valid(result)) throw new TypeError('invalid oracle result (total includes skips)');
  return prefix + JSON.stringify(result);
}

// A batch may run a suite in one process per engine. Join only complete reports
// of the same suite revision. An empty log, a duplicate or a mixed revision is an error.
export function combinedScores(logs) {
  let suite;
  for (const log of logs) {
    const lines = log.split(/\r?\n/).filter((line) => line.startsWith(prefix));
    if (lines.length !== 1) throw Error('Expected one oracle report from each check');
    const part = JSON.parse(lines[0].slice(prefix.length));
    if (!valid(part)) throw Error('Invalid oracle report from child check');
    suite ??= { name: part.name, version: part.version, engines: {} };
    if (part.name !== suite.name || part.version !== suite.version) throw Error('Mismatched oracle reports');
    for (const [engine, score] of Object.entries(part.engines)) {
      if (Object.hasOwn(suite.engines, engine)) throw Error('Duplicate result for ' + engine);
      suite.engines[engine] = score;
    }
  }
  return oracleFooter(suite);
}

// Ignore incomplete lines from interrupted runs. Never infer cases from human-readable output.
export function oracleColumns(log) {
  const engines = [], suites = [];
  for (const line of log.split(/\r?\n/)) {
    if (!line.startsWith(prefix)) continue;
    let result;
    try { result = JSON.parse(line.slice(prefix.length)); } catch { continue; }
    if (!result || !valid(result)) continue;
    const counts = {}, versions = {};
    for (const [engine, { version, passed, total, skips, reqs }] of Object.entries(result.engines)) {
      versions[engine] = version;
      counts[engine] = reqs ? { passed, total, skips, reqs } : { passed, total, skips };
    }
    engines.push(versions);
    suites.push({ name: result.name, version: result.version, counts });
  }
  return suites.length ? { oracles: JSON.stringify(suites), engines: JSON.stringify(engines) } : { oracles: '', engines: '' };
}

export function oracleSummary(row) {
  if (!row?.oracles) return '';
  const versions = JSON.parse(row.engines);
  return JSON.parse(row.oracles).map(({ name, version, counts }, i) => {
    const scores = Object.entries(counts).map(([engine, { passed, total, skips }]) =>
      `${engine} ${versions[i][engine]} ${passed}/${total} (${skips.length} skipped)`);
    return `${name}@${version} ${scores.join(', ')}`;
  }).join(' | ');
}
