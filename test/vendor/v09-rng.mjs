// Seeded random numbers for checks, fuzzers and probes, one generator: mulberry32 (Tommy Ettinger's, public domain).

//   const r = rng(seedFromEnv(1)); r() in [0, 1); r.int(n) in 0..n-1; r.range(a, b) in a..b; r.pick(xs); r.shuffle(xs)
// The same seed gives the same numbers in every Node, so a failing run is replayed with SEED=<n>; seedFromEnv prints the
// seed it used on stderr when SEED was not given. It is the generator 35 files already wrote out (0x6d2b79f5; lab/sat's
// harness.mjs among them) and gives the same numbers as theirs. A port of an oracle's own generator (BASIC's RND, a
// spec's LCG) stays the oracle's: this is for numbers whose only job is to be varied and replayable.
import { cliEngineFlags } from './v12-cli.mjs';

export function rng(seed = 1) {
  let a = seed | 0;
  const r = () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  r.int = (n) => Math.floor(r() * n);
  r.range = (lo, hi) => lo + Math.floor(r() * (hi - lo + 1));
  r.pick = (xs) => xs[Math.floor(r() * xs.length)];
  r.shuffle = (xs) => { for (let i = xs.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [xs[i], xs[j]] = [xs[j], xs[i]]; } return xs; };
  r.seed = seed;
  return r;
}

// SEED from the environment or --seed=<n>, else the fallback; a fallback of 'time' takes a fresh seed and says it, so the run can be repeated
export function seedFromEnv(fallback = 1, argv = process.argv.slice(2)) {
  if (process.env.SEED !== undefined && process.env.SEED !== '') return Number(process.env.SEED);
  const sFlag = cliEngineFlags(argv).seed;
  if (sFlag !== null && sFlag !== '') return Number(sFlag);
  if (fallback !== 'time') return fallback;
  const s = Date.now() % 2147483647; console.error(`# SEED=${s}`); return s;
}
