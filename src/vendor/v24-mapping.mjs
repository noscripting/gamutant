// The mappers (.fit-screen, --gamut-method, --gamut-target) and the gamut's edge (.screen-edge): CSS Color 4 §14's binary
// search with local MINDE (minde()), its Ray Trace and EdgeSeeker, Ottosson's adaptive L0, and the edge by chroma
// halvings (mapper()). coreParts() in core.mjs wires them to their classes, targets and methods.
import { createRequire } from 'node:module';
import { DIST, GUARD, IN0, SEED, X, alphaLin, n9, test } from './v23-common.mjs';
import { CAP_SC } from './v38-polyhedron.mjs';
import { PRECOMPUTED_ADAPTIVE, PRECOMPUTED_PROPHOTO_XYZ, PRECOMPUTED_SEC } from './v39-mapping-constants.mjs';
import { compileHelperFunction } from './v25-part-ir.mjs';
export { CAP_SC };

// Two searches. .fit-screen maps a color with CSS Color 4's gamut mapping (minde() below: binary search with local
// MINDE, the answer Color.js 0.7.1's 'css' method gives). .screen-edge (with --gamut-rel) needs the
// gamut's edge itself (how much chroma fits at a lightness and hue): mapper() below. Separate classes, so .fit-screen
// never pays for the edge (a dormant chain gated by an unset var() still cost Chrome 20 us a color to substitute). The two answers differ: MINDE stops
// where the color is a just-noticeable difference (deltaEOK 0.02) from its clip and clips it, so it stays more vivid


// The edge: the gamut boundary at the color's own L and h, by 6 chroma halvings and one secant step.
// A test converts the point to the target's linear RGB (channels unclamped); its alpha is min(r, g, b, 1 - max(r, g, b)),
// which the alpha clamp leaves above 0 in gamut and at 0 out, and the next point steps up or down by sign(alpha). After 6
// tests the edge is in [lo, lo + 1/128]. Each channel's crossing there is a secant between the two ends: -log(its
// distance to the nearest face) at lo and log(how far out it is) at the top, mixed half and half in linear RGB, give
// log(out / distance) / 2 a channel, and the earliest crossing is t = 1 / (1 + exp(2 max(r, g, b))) of the bracket (the
// trial's log secant). Out: the input's own l and h through a color-mix() whose `none` channels take them, chroma
// k x edge, the input's own chroma ignored: #11946's relative chroma, "for a lightness of 80% and a hue of 20, I want a
// color with the maximum chroma possible in the P3 gamut" (its opening post; postcss-oklch-relative-chroma), RC = k.
// Linear RGB, not the gamut's gamma encoding: there the secant needs 8 tests. test/mapper-check.mjs and test/ref/methods.mjs check it.
export const TESTS = 6, W = (k) => 0.5 / 2 ** (k + 1); // test k steps by W(k): 0.25, 0.125 ... 0.0078125
// .screen-edge's input: the input's l and h; its chroma counts only to tell a grey (#11946's chroma is relative, so a
// grey's hue picks the edge). A grey's hue is 0 (CSS Color 4 §4.4.1: a hue a conversion leaves powerless is missing,
// which behaves as 0), or the hue written where the input is an oklch() of chroma 0 (§4.4.1: a powerless component
// manually specified acts as normal). Grey is a chroma of 1e-4 or less in IN0, not the spec's 4e-6: Chrome 155 and
// Firefox 159 convert white to chroma 5e-5.
// IN0 loses a written grey's hue (Chrome reads oklch(0.6 0 120) as hue 315), so that hue is read from the input as
// given, where its own oklch() chroma is exactly 0. The two hues, each 0 where it doesn't apply, are summed as
// lightnesses (h / 360, below 1) in a 50% oklch mix and read back times 720. Registered (--gamut--se): as --gamut--src's
// text, read three times, it took Chrome from 92 to 110 µs a color.
const EDGE_SRC = `oklch(from color-mix(in oklch, oklch(from var(--gamut--in0) l c none / none), oklch(from color-mix(in oklch, oklch(from var(--gamut--in0) calc(h * clamp(0, sign(c - 0.0001), 1) / 360) none none / 1), oklch(from ${SEED} calc(h * (1 - sign(c)) / 360) none none / 1)) none none calc(l * 720) / 1)) l c h / none)`;
// Below lightness EDGE_L the edge is searched at EDGE_L and scaled to the input's own: in OKLab a ray from black in
// linear light is a ray from black, so under every target's lowest primary (prophoto-rgb's blue, L 0.217) the gamut is
// a cone and the edge's chroma is L times its chroma at L 1, exactly. Searched at its own lightness, a near-black edge
// fell inside the halvings' last bracket, 0.0078 wide: at L 0.001 h 0 in sRGB 0.0000886 for 0.000405 (an
// audit, 2026-10-28)
const EDGE_L = 0.15;
// One search, an encoding a caller's. A search runs n steps from a start; step(state, k, last) writes the next state
// from the one before, and is where an encoding lives: what a state holds (a point, t in alpha, t in chroma) and how a
// test's answer becomes the next step (sign(alpha), a sign of E against the band, a flag in alpha). With name, each
// state is a register (name(k + 1), declared once and read back by var()), so a step names the state before once;
// without, each state nests in the next as text (the edge's whole search is one value, --gamut--p). Returns the
// declarations (none without name) and the last state as the next step would read it.
export function search({ n, start, step, name = null }) {
  let state = start; const decls = [];
  for (let k = 0; k < n; k++) {
    const next = step(state, k, k === n - 1);
    const nm = name && name(k + 1);
    if (nm) { decls.push(`${nm}: ${next};`); state = `var(${nm})`; } else state = next;
  }
  return { decls, last: state };
}
export const STEPS = 24; // palette steps the fallback numbers without sibling-index() (README.md: 24)
export const SEC_DIST = 'calc(0.5 - max(abs(var(--gamut--sec-r, r) - 0.5), abs(var(--gamut--sec-g, g) - 0.5), abs(var(--gamut--sec-b, b) - 0.5)))';
export const SEC_DIST2_PP = 'calc(0.5 - max(var(--gamut--sec-r, r) - 0.5, abs(var(--gamut--sec-g, g) - 0.5), abs(var(--gamut--sec-b, b) - 0.5)))';
export function mapper(LIN = 'var(--gamut--lin)', { useTpls = false } = {}) {
  // The first point is chroma W0 at the input's own l and h, by a mix, not back through the linear test color: for a
  // vivid input (oklch(0.52 1.2 220)) that round trip moved the hue, and the whole search ran at it, up to 4.9/255 off (a
  // search, 2026-10-26). Along some hues the line leaves the gamut and comes back (pure blue, #0000ff, is in gamut at chroma
  // 0.313 with a first exit at 0.265): the halvings land on one crossing, and a second search below finds the last.
  // The search spans chroma 0 to 0.5, the most sRGB, Display P3, rec2020 (0.464) and a98-rgb have; prophoto-rgb's edge
  // reaches 1.49, so there its steps are 3 times as wide (--gamut--sw: 3, exact binary powers W(k) * SW, and by which
  // the bracket's low end rides in alpha, which stops at 1).
  const SW = 'var(--gamut--sw, 1)', Wv = (k) => `${W(k)} * ${SW}`;
  const testL = (from, flag = DIST) => `color(from ${from} ${LIN} r g b / ${flag})`;
  const testStep = (from, flag) => (useTpls && flag === DIST ? `color(from ${from} var(--gamut--se-t1))`
    : useTpls && flag === 'var(--gamut--se-dt)' ? `color(from ${from} var(--gamut--se-t2))`
    : testL(from, flag));
  // The register keeps the input's own hue and lightness: a conversion that drops a near-grey point's hue (oklch(0.984
  // 0.0078 h) came back with hue 0 in Safari) would put the secant's two ends at the wrong hue, and Firefox's round trips
  // through srgb-linear moved the lightness of a point far past sRGB (oklch(0.297419 0.31 238.33) to 0.295837, which put
  // its prophoto-rgb edge 1.15/255 off).
  // The edge's encoding: a state is the point itself, chroma in its channel; the test leaves its distance to the faces in
  // alpha, and the step is sign(alpha). The last step keeps the bracket's low end, its chroma / sw in alpha
  const halvings = (flag, n = TESTS) => `color-mix(in oklch, ${search({
    n, start: `color-mix(in oklch, var(--gamut--se-lh), oklch(none calc(${Wv(0)}) none / 1))`,
    step: (e, k, last) => `oklch(from oklab(from ${testStep(e, flag)} var(--gamut--se-ab)) ${last ? 'none' : 'l'} calc(${last ? `c / 1000 + (sign(alpha) - 1) * ${Wv(k)}` : useTpls ? `c / 1000 + ${W(k)} * var(--gamut--se-s)` : `c / 1000 + (sign(alpha) - 0.5) * ${Wv(k)}`}) ${last ? 'none / 1' : 'h'})`,
  }).last}, var(--gamut--se-lh))`;
  const expr = halvings(DIST);
  const floor = (e) => `max(0.001, ${e})`, D = (x) => `1e9 * (0.5 - abs(${X[x]} - 0.5))`;
  // Unified distance-to-nearest-face macro: d(x) = 0.5 - |x - 0.5| gives min(x, 1-x) inside and -max(-x, x-1) outside.
  // Scaling both ends by 1e9 cancels log(1e9) in color-mix() while keeping the floor at 0.001 (survives WebKit 6-decimal currentColor var() serialization).
  // Subtracting 100 * max(0, -sign(c)) skips dip channels strictly outside (< 0) in lastExit while acting as exact identity on in-gamut (c >= 0) first-exit brackets.
  const dBody = `${LIN} ${['r', 'g', 'b'].map((x) => `calc(0.5 - abs(${X[x]} - 0.5))`).join(' ')}`;
  const loBody = `${LIN} ${['r', 'g', 'b'].map((c) => `calc(-1 * log(${floor(`1e9 * ${c}`)}))`).join(' ')}`;
  const hiBody = `${LIN} ${['r', 'g', 'b'].map((c) => `log(${floor(`-1e9 * ${c}`)})`).join(' ')}`;
  const ends = (p, lo, hi, skip = '') => [
    useTpls
      ? `color(from color(from ${lo} var(--gamut--se-d)) var(--gamut--se-lo))`
      : `color(from ${lo} ${LIN} ${['r', 'g', 'b'].map((x) => `calc(-1 * log(${floor(D(x))})${skip && skip(x)})`).join(' ')})`,
    useTpls
      ? `color(from color(from ${hi} var(--gamut--se-d)) var(--gamut--se-hi))`
      : `color(from ${hi} ${LIN} ${['r', 'g', 'b'].map((x) => `log(${floor(`1e9 * (abs(${X[x]} - 0.5) - 0.5)`)})`).join(' ')})`,
  ];
  const [low, high] = ends('p', 'var(--gamut--p)', `oklch(from var(--gamut--p) l calc(c + ${Wv(TESTS - 1)}) h)`);
  const mix = `color-mix(in ${LIN}, ${low}, ${high})`;
  // Out, carried in channels: Firefox serializes a registered color's alpha and a color-mix()'s to 2 or 3 decimals
  // (0.632812 comes back 0.63), which put 448 of 2,855 colors up to 28/255 off when the edge rode in alpha. Only the
  // secant's fraction t rides in alpha (rounded, it moves the edge by w / 255 at most); a color-mix() of none channels
  // gathers the bracket's low end as c and t as alpha in one color, which takes c + w t, the first exit.
  // (A mix whose colors both have a none alpha zeroes the channels, so one of them never does.)
  const tOf = (m) => `oklch(from color(from ${m} ${LIN} 0 0 0 / calc(1 / (1 + exp(2 * max(r, g, b))))) none none none / alpha)`;
  const gather = `color-mix(in oklch, oklch(from var(--gamut--p) none c none / none), ${tOf(mix)})`;
  const first = `oklch(from ${gather} none calc(c + ${Wv(TESTS - 1)} * alpha) none / none)`;
  return { p: expr, dBody, loBody, hiBody, ...lastExit({ LIN, testL, halvings, ends, tOf, Wv, SW, first, mix, useTpls }) };
}

// The last exit. Near a primary the line can leave the gamut by a hair and come back: in sRGB within 0.1 degrees of blue's
// hue at lightness 0.38 to 0.47 one channel dips under 0 by up to 0.00066 in linear light and the gamut comes back for
// 0.001 to 0.005 of chroma before another channel crosses for good, and at blue's own lightness and hue (#0000ff) only
// blue itself is past the dip. The halvings above land on the first exit there (#0000ff gave rgb(0 49 229)). A second
// search, --gamut--se-q, takes a point outside by under TOL as inside, so it steps over the dip; its last bracket, widened
// one step down, gives the crossing of the channel that crosses in it (a channel outside at the bracket's low end is the
// dip's and is left out), less BACK, as --gamut--se-c. Kept only where it is in gamut and past the first: any point in
// gamut is at or below the last exit, so it never overshoots. And an input in gamut is itself at its lightness and hue,
// so the edge is at least its chroma (scaled to EDGE_L's search below it). In a JS model of the sheet's steps on 5,824
// 8-bit colors near blue: 214 more than 1/255 off the last exit before, 1 after (rgb(0 28 150), 28/255); 3,000 random
// colors and an L x h sweep of the sRGB gamut unchanged (a review, 2026-11-01). To prophoto-rgb at hues 196 to 206 and
// lightness 0.42 to 0.56, red dips under 0 by up to 0.02 and the line comes back in up to chroma 0.98, a real color
// (its cone responses positive): there the second search leaves red's floor out (--gamut--dist2). In the JS model, an
// L x h sweep to prophoto-rgb, 35 more than 1/255 off the last real exit before, 4 after (9.9/255 at L 0.56 h 206, a
// sliver 0.0005 wide; 1.3 at the yellow cusp), every other gamut unchanged.
// One halving more than the first search's, so the bracket the secant crosses is half as wide: to prophoto-rgb at L 0.99
// h 103 (an audit, 2026-11-01: oklch(0.99 0.3 103.1) 100/255 short), green passes 1 by up to 0.0034 and the line comes
// back in for 0.0028 of chroma at 0.26; prophoto-rgb's TOL is 0.005 (--gamut--tol), and over the 6-halving bracket the
// secant overshot that sliver by 0.0016. In the JS model, an L x h sweep to prophoto-rgb, the worst against any last exit
// went from 166/255 to 9.9 (the sliver below); sRGB and Display P3 none over 1/255 either way.
const TOL = 'var(--gamut--tol, 0.001)', BACK = 0.0002, GATE = 0.005, DIST2 = `var(--gamut--dist2, ${DIST})`;
function lastExit({ LIN, testL, halvings, ends, tOf, Wv, SW, first, mix, useTpls }) {
  const w = Wv(TESTS), q = halvings('var(--gamut--se-dt)', TESTS + 1);
  const D = useTpls ? 'var(--gamut--dist)' : DIST;
  // Stage D(x) = 0.5 - |X[x] - 0.5| once before log() and sign() via shared --gamut--se-d / --gamut--se-lo macros
  const loD = useTpls
    ? `color(from oklch(from var(--gamut--se-q) l calc(c - ${w}) h) var(--gamut--se-d))`
    : `color(from oklch(from var(--gamut--se-q) l calc(c - ${w}) h) ${LIN} ${['r', 'g', 'b'].map((x) => `calc(0.5 - abs(${X[x]} - 0.5))`).join(' ')})`;
  const low = `color(from ${loD} ${LIN} ${['r', 'g', 'b'].map((c) => `calc(-1 * log(max(0.001, 1e9 * ${c})) - 100 * min(1, 1 - sign(${c})))`).join(' ')})`;
  const [, high] = ends('q', 'var(--gamut--se-q)', `oklch(from var(--gamut--se-q) l calc(c + ${w}) h)`);
  const gather = `color-mix(in oklch, oklch(from var(--gamut--se-q) l c h / none), ${tOf(`color-mix(in ${LIN}, ${low}, ${high})`)})`;
  const q2 = `oklch(from ${gather} l calc(c + ${w} * (2 * alpha - 1) - 0.00014 - 0.00006 * ${SW}) h / 1)`;
  // One color gathers the three: the candidate's chroma / sw as l and its in-gamut test as alpha (1 in, 0.5 out: Chrome
  // 155 zeroes a color-mix() of a color at alpha 0), the first exit as c, and the input's chroma (where the input is in
  // gamut, to 0.0002 in linear light: #0000ff's distance is 0, and Chrome 155 keeps a registered oklch()'s hue to 3
  // decimals, which puts blue written as oklch() 0.00013 past its face, under 0.7/255 even near 0; scaled to the
  // search's lightness, / sw) as a hue of up to 180
  const inside = (tol) => `calc(0.5 + 0.5 * sign(max(0, ${D}${tol})))`;
  const cand = `oklch(from var(--gamut--se-c) l none none / alpha)`;
  const q2t = `oklch(from ${testL(q2, inside(''))} calc(c / ${SW}) 0 0 / alpha)`;
  const input = `oklch(from ${testL('var(--gamut--in0)', inside(' + 0.0002'))} none none calc(c * max(l, ${EDGE_L}) / max(l, 0.000001) * (2 * alpha - 1) / ${SW} * 360) / none)`;
  const all = `color-mix(in oklch, color-mix(in oklch, ${cand}, ${first}), ${input})`;
  const edge = `oklch(from ${all} none calc(max(c, l * ${SW} * (2 * alpha - 1), h / 360 * ${SW})) none / none)`;
  // out: the input's own l and h (--gamut--se), chroma k x edge, the edge scaled to the input's lightness below EDGE_L
  const out = `oklch(from color-mix(in oklch, oklch(from var(--gamut--se) l none h / 1), ${edge}) l calc((var(--gamut--k) + 1) * c * l / max(l, ${EDGE_L})) h / 1)`;
  // Where if() parses (Chrome), the second search runs only where the point GATE past the first search's bracket is
  // outside by under TOL, as in a dip; at an ordinary edge the line falls away faster. In the JS model it skipped none of
  // the 742 colors the second search changes (of 35,650 8-bit colors near blue and 4,000 random), and runs for 0.8% of
  // the random ones, 6 to 9% of an L x h sweep of sRGB and Display P3 (a review, 2026-11-01). A flag of 0.5 skips.
  // Chrome 155, 256 changing colors: 49 ms ungated, 39 gated, 26 before the second search.
  const need = `oklch(from ${testL(`oklch(from var(--gamut--p) l calc(c + ${Wv(TESTS - 1)} + ${GATE} * ${SW}) h)`, `calc(${DIST2} + ${TOL})`)} 0 0 0 / calc(0.5 + 0.5 * sign(alpha)))`;
  return { q, q2: q2t, out, need, skip: 'style(--gamut--se-n: oklch(0 0 0 / 0.5))' };
}


// --gamut--k), the search point, and out clipped to the target and keeping the input's alpha (palette steps
// are made colors: opaque). edge.css once took mapper() alone and painted black after --gamut--se came in (a review,
// 2026-10-31).
export function screenEdge(LIN = 'var(--gamut--lin)', CLIP = `var(--gamut--clip, ${LIN})`, { cl = 'clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1)' } = {}) {
  const { p, q, q2, out, need, skip, dBody, loBody, hiBody } = mapper(LIN, { useTpls: true });
  // the edge clipped to the target last, in its own channels (an estimate can land just past it: prophoto-rgb at L 0.96
  // h 95 gave blue -0.017 encoded, an audit, 2026-10-28); a point inside is itself. Scaling (a, b) by 1000 in oklab
  // keeps hue alive past Chrome 158's 0.02 powerless-hue threshold on low-chroma outputs.
  const edgeClip = (x) => `oklch(from oklab(from color(from ${x} ${CLIP} ${cl}) var(--gamut--se-ab)) l calc(c / 1000) h / 1)`;
  const alphaIn = (x) => `oklch(from color-mix(in oklch, ${x.replace(/ \/ 1\)$/, ' / none)')}, oklch(from ${SEED} none none none / calc(0.5 + alpha / 2))) l c h / calc(2 * alpha - 1))`;
  return { src: [
    `--gamut--in0: ${IN0};`,
    `--gamut--se: ${EDGE_SRC};`,
    `--gamut--se-lh: oklch(from var(--gamut--se) max(l, ${EDGE_L}) none h / none);`,
    '--gamut--se-s: (sign(alpha) - 0.5) * var(--gamut--sw, 1);',
    '--gamut--se-ab: l calc(1000 * a) calc(1000 * b) / alpha;',
    `--gamut--se-dt: calc(var(--gamut--dist2, var(--gamut--dist)) + ${TOL});`,
    `--gamut--se-t1: ${LIN} r g b / var(--gamut--dist);`,
    `--gamut--se-t2: ${LIN} r g b / var(--gamut--se-dt);`,
    `--gamut--se-d: ${dBody};`,
    `--gamut--se-lo: ${loBody};`,
    `--gamut--se-hi: ${hiBody};`,
    '--gamut--k: calc(var(--gamut-rel, 1) - 1);',
  ],
    p, q, q2, need, skip, out: alphaIn(edgeClip(out)) };
}

// The spec's mapper (.fit-screen): CSS Color 4 §14.2.1, binary search with local MINDE. The test at a point p: its clip
// in the target's linear RGB and its negation in OKLab (1 - l, -a, -b), mixed half and half in OKLab, hold half the
// OKLab difference (l offset by 0.5), so deltaEOK(p, clip(p)) < 0.02 is hypot(l - 0.5, c) < 0.01 (in gamut it is 0: the
// in-gamut test is the same test). Both chains search as the spec does, over [0, the input's chroma], stopping where
// Color.js returns (E within 0.0001 under 0.02). N - 1 halvings, an Nth test whose distance is kept, the
// bracket's other end tested, and a secant on E between them aimed at 0.01995: Color.js returns the first midpoint whose
// E is within 0.0001 below 0.02, so its answer lies in that band, and the middle of it agrees best (4 of 400,000
// out-of-gamut colors more than 2/255 off Color.js, worst 4/255, each a Color.js early return somewhere in a band wider
// than the bracket; 6 halvings aimed at 0.02 were 34, worst 10; test/ends-check.mjs holds the ends). Chrome and WebKit
// (one fused chain): the point's chroma rides in the difference's alpha (the negation has alpha c, the clip none, so
// both mix at alpha c and the difference is unweighted), and the next point is that chroma plus or minus the step at the
// input's l and h, one color-mix() a test. Firefox rounds that alpha, so there the test is a flag in alpha (0.25 or
// 0.75, which rounding keeps on its side of 0.5) mixed into the point, and the answer leaves in channels. Out: chroma
// min(c, c*) at the input's l and h (0 at l >= 1 or l <= 0: white, black), clipped.
// Returns the registers, the declarations, the output, Firefox's declarations and output, the main lane's registers
// (Firefox sets them to initial before its own), and c* (where the fused search stops, as 2 * alpha - 1). Firefox runs
// 'rel:10' (ten tests, two relative colors each, nested in one register: a currentColor input maps).
// The spec's just-noticeable difference (deltaEOK 0.02) and the band Color.js returns in (E within BAND under JND): the
// step stops there and the secant aims at its middle, AIM. Tests that read half the difference (hypot(l - 0.5, c)) use
// each of them halved; the input's own test rides in the hue, IN_HUE in gamut, 0 out, half of it at the edge.
const JND = 0.02, BAND = 0.0001, AIM = JND - BAND / 2, IN_HUE = 180;
const half = (x) => n9(x / 2);
// Per-target chroma cap for rel:10's search bracket [0, min(C, cap)]: >= 0.5 so normal inputs (C <= 0.5) keep Color.js's
// exact [0, C] midpoints, while huge-chroma inputs (C up to 4) get an 8x tighter bracket without a secant (fixing 3.58/255
// misses on C > 0.5). ProPhoto RGB keeps cap 4 for its non-convex dip at h 195-206deg.
export const FF_CAP = { srgb: 0.35, 'display-p3': 0.415, rec2020: 0.5, 'a98-rgb': 0.42, 'prophoto-rgb': 4 };
// Factored 3-division convex outer polyhedron of the deltaEOK = 0.02 shell in OKLab (l, a, b) per monotone target
// (9-11 planes grouped into 3 shared apexes L=-0.04, L=-0.11, L=1.035 => only 3 divisions, 0 hypot/sqrt/trig,
// 0.00000 leak: max(C_jnd/cap) <= 0.939, min(C_jnd/cap) >= 0.461 across sRGB, Display P3, Rec. 2020 and a98-rgb).
// Guaranteeing C_jnd / C_src >= 0.461 everywhere lets Chrome/WebKit search [0.45, 1] in 5 evals (oklab-2sec:3:
// 2 halvings + e + other + p1, 3 registers, 2,855/2,855 gate pass across all 3 engines) and Firefox drop from
// 8 evals to 7 evals (rel-sec:7). ProPhoto RGB keeps cap 4 on [0, 1] with oklab-2sec:6.
// c* and a test's t ride in alpha as 0.5 + x / 2 (alpha stops at 1, and x reaches 1); read back as 2 alpha - 1
const pack = (x) => `${x} / 2 + 0.5`, unpack = (a) => `2 * ${a} - 1`;
// deltaEOK from a point to its clip, in calc() of the target's linear channels (in --gamut--ff-s: srgb-linear for sRGB,
// rec2020, a98-rgb and prophoto-rgb, display-p3-linear for Display P3) through LMS and R d (R upper triangular, R^T R =
// LMS_OK^T LMS_OK), with literal 6-digit coefficients (0 var() lookups per step: 836 B vs 1,932 B + 72 var() lookups).
// For rec2020, a98-rgb and prophoto-rgb, unclipped LMS(p) is directly srgb-linear -> LMS (identical 3-term sum), while
// clipped LMS uses clamp(0, secVals(target).rgb, 1). Unsigned cube roots in sRGB and Display P3; signed in the other three.
const ffCache = new Map(), ffObjCache = new Map();
export const FF_DELTA_E_EXPR = 'hypot(1.98933*var(--gamut--ff-d0) - 2.32061*var(--gamut--ff-d1) + .437066*var(--gamut--ff-d2),1.32492*var(--gamut--ff-d1) - .54063*var(--gamut--ff-d2),.61131*var(--gamut--ff-d2))';
export function ffDeltaEObj(target = 'srgb') {
  if (ffObjCache.has(target)) return ffObjCache.get(target);
  const num = (x, d = 6) => String(+x.toPrecision(d)).replace(/^(-?)0\./, '$1.');
  const kc = adaptiveConstants(target, 1), isPP = target === 'prophoto-rgb';
  let ch = 'rgb', sv = null, kcUnclip;
  if (isPP) {
    // ProPhoto RGB reads xyz-d65 (x y z) directly: Chrome's xyz-d65 -> srgb-linear matrix shifts L_unclip by ~1.7e-5
    // near ProPhoto's cyan-blue edge where L crosses 0 and cbrt'(L) blows up, whereas xyz-d65 agrees to 7 digits in all 3 engines.
    ch = 'xyz';
    const cols = PRECOMPUTED_PROPHOTO_XYZ.cols;
    const expr = (i) => `calc(${[0, 1, 2].map((j) => {
      const v = cols[j][i];
      return `${j ? (v < 0 ? ' - ' : ' + ') : (v < 0 ? '-' : '')}${Math.abs(v)} * ${ch[j]}`;
    }).join('')})`;
    sv = { r: expr(0), g: expr(1), b: expr(2) };
    kcUnclip = PRECOMPUTED_PROPHOTO_XYZ.unclip;
  } else {
    kcUnclip = ['srgb', 'display-p3'].includes(target) ? kc : adaptiveConstants('srgb', 1);
    sv = ['rec2020', 'a98-rgb'].includes(target) ? secVals(target) : null;
  }
  const signed = !['srgb', 'display-p3'].includes(target);
  const ffX = (j, c) => (c ? (sv ? `var(--gamut--ff-c${'rgb'[j]})` : `clamp(0,${ch[j]},1)`) : ch[j]);
  const ffL = (k, c) => {
    const src = c ? kc : kcUnclip;
    return [0, 1, 2].map((j) => {
      const v = src[`n${3 * k + j}`];
      return `${j ? (v < 0 ? ' - ' : ' + ') : (v < 0 ? '-' : '')}${num(Math.abs(v), 6)}*${ffX(j, c)}`;
    }).join('');
  };
  const cbrt = (x, sg) => (sg && signed ? `sign(${x})*pow(abs(${x}),1/3)` : sg ? `pow(max(0,${x}),1/3)` : `pow(${x},1/3)`);
  // N[0] is nonnegative for srgb, display-p3, rec2020 and a98-rgb; only prophoto-rgb has a negative entry (N[0][2] = -0.06824)
  const ffD = (k) => `(${cbrt(ffL(k, true), !k && isPP)} - ${cbrt(ffL(k, false), true)})`;
  const obj = { cr: sv ? `clamp(0,${sv.r},1)` : null, cg: sv ? `clamp(0,${sv.g},1)` : null, cb: sv ? `clamp(0,${sv.b},1)` : null, d0: ffD(0), d1: ffD(1), d2: ffD(2) };
  ffObjCache.set(target, obj);
  return obj;
}
export function ffDeltaE(target = 'srgb') {
  if (ffCache.has(target)) return ffCache.get(target);
  const o = ffDeltaEObj(target);
  const clipDecls = o.cr ? `--gamut--ff-cr: ${o.cr}; --gamut--ff-cg: ${o.cg}; --gamut--ff-cb: ${o.cb}; ` : '';
  const res = `${clipDecls}--gamut--ff-d0: ${o.d0}; --gamut--ff-d1: ${o.d1}; --gamut--ff-d2: ${o.d2};`;
  ffCache.set(target, res);
  return res;
}
// main, 2026-11-27: 'oklab-2sec:5:to:0.45', 7 evals on [0.45, 1]. The 5-eval 'oklab-2sec:3' left G6's 2/255: against
// Color.js 0.7.1, Chrome and WebKit, oklch(0.2755 0.4354 258.92) to srgb 4.36 and 4.33/255, oklch(0.9172 0.3666 132.89)
// to display-p3 4.34 and 5.96, and gamut.fyi's figure 0.002 of chroma off at oklch(0.195 0.23 257). The same three with
// 6 evals ('oklab-2sec:4:to:0.45'): 2.68, 2.64; 3.32, 5.00; 0.0004. With 7: 0.65, 0.63; 1.19, 3.00; 0.0000. fit-screen,
// 256 elements (both orders): 6 evals +9 to 13% in Chrome, +10 to 12% in WebKit; 7 evals +11 to
// 14% and +20%. Firefox has its own lane.
// 2026-11-30, 'oklab-2sec:3:to:0.616' to ':4:': one halving more, 6 evals. With 5, the second secant paired two points
// on one side of the band and extrapolated where E is flat (oklab(0.28428 -0.06575 -0.34355): E 0.019474 and 0.019484
// at t 0.904 and 0.908, so the step ran to the 0.048 cap and painted 0,0,146 for 0,0,141), and one secant could not
// cross the kink where a clipped channel reaches 0 (lch(100 127.9787 97.83162): blue 5 for 0). Firefox's own mapper
// found six such colors in 20,100 (test/firefox-mapper-check.mjs --fuzz; LOG.md); a model of this lane in doubles
// against Color.js 0.7.1 css, 100,000 random OkLCh to sRGB, colors over 2/255: 5 evals 12 (worst 15), 6 evals 6
// (worst 9) and all six within 2, 7 evals ('5:to:0.45') 3 (worst 6), a third secant 6 (worst 11).
export function minde(N = 10, { main = 'oklab-2sec:6:to:-0.008', cl = 'clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1)' } = {}) {
  // 0 where E is already in the band [lo, hi] (the search stopped there), 1 elsewhere (1 sign + 1 abs vs 2 clamps + 2 signs)
  const notInBand = (E, lo, hi) => `clamp(0, sign(abs(${E} - ${n9((lo + hi) / 2)}) - ${n9((hi - lo) / 2)}), 1)`;
  const S = 2, LIN = 'var(--gamut--lin)';
  const clip = (p, a) => `color(from ${p} ${LIN} ${cl} / ${a})`;
  // Unified pure-OKLab single-secant fused lane (6 halvings + bracket-end + 1 linear secant, 2 registers --gamut--n / --gamut--e,
  // zero 24-bit float packing, zero 2nd secant, handles all 5 targets including ProPhoto RGB with scalar FF_CAP).
  const oklab1SecLane = (n = 7) => {
    const invUVal = 256, span = 1, t0 = 0.5, w2Val = n9(span * S * W(n - 1)), tFloor = '0.004', hp = 'm';
    const helperDecls = [
      `--gamut--${hp}-at: l calc(a * alpha) calc(b * alpha) / alpha;`,
      `--gamut--${hp}-cl: ${LIN} ${cl} / alpha;`,
      `--gamut--${hp}-sc: calc(l / alpha / ${invUVal}) calc(a / (alpha * alpha)) calc(b / (alpha * alpha)) / alpha;`,
      `--gamut--${hp}-el: hypot(${2 * invUVal} * alpha * l - 1, (4 * alpha - 2) * alpha * a, (4 * alpha - 2) * alpha * b);`,
      `--gamut--${hp}-st: sign(round(to-zero, ${n9(2 * AIM / BAND)} - ${n9(2 / BAND)} * var(--gamut--${hp}-el)));`,
    ];
    const atLab = (t) => `oklab(from color-mix(in oklab, var(--gamut--src), ${t}) var(--gamut--${hp}-at))`;
    const M0Lab = `oklab(from var(--gamut--src) l calc(a * ${t0}) calc(b * ${t0}) / ${t0})`;
    const testLab = (p) => `color-mix(in oklab, oklab(from color(from ${p} var(--gamut--${hp}-cl)) var(--gamut--${hp}-sc)), var(--gamut--n))`;
    const ELab = `var(--gamut--${hp}-el)`;
    const stepLab = `var(--gamut--${hp}-st)`;
    const nDecl = `--gamut--n: oklab(from var(--gamut--src) calc((1 - l) / ${invUVal}) calc(-1 * a) calc(-1 * b) / 1);`;
    const chain = search({ n: n - 1, start: M0Lab,
      step: (t, k) => `oklab(from ${testLab(k ? atLab(t) : t)} none none none / calc(${unpack('alpha')} + ${n9(span * S * W(k) / 2)} * ${stepLab}))` });
    const eDecl = `--gamut--e: oklab(from ${testLab(atLab(chain.last))} calc(${ELab} / 2) calc(${unpack('alpha')}) none / 1);`;
    const other = atLab(`oklab(from var(--gamut--e) none none none / calc(clamp(${tFloor}, a + ${w2Val} * sign(${half(JND)} - l), 1)))`);
    const b1Expr = `color-mix(in oklab, var(--gamut--e), oklab(from ${testLab(other)} none none calc(${ELab} / 2) / none))`;
    const t1Color = `oklab(from ${b1Expr} none none calc(clamp(0.001, a + ${w2Val} * clamp(-1, (${half(AIM)} - l) / max(0.000001, abs(b - l)), 1), 1)) / none)`;
    const inFlag = `oklab(from ${testLab('oklab(from var(--gamut--src) l a b / 1)')} none calc(max(0, sign(${JND} - ${ELab}))) none / none)`;
    const cs = `oklab(from color-mix(in oklab, ${t1Color}, ${inFlag}) none none calc(max(b, a)) / none)`;
    const rawOut = clip(`oklab(from color-mix(in oklab, oklab(from var(--gamut--src) l a b / 0.001), oklab(from ${cs} none 0 0 / calc(0.001 / b - 0.001))) l a b / 1)`, 'none');
    const out = alphaLin(rawOut);
    const fused = ['--gamut--n', '--gamut--e'];
    return { regs: fused, fused, decls: [nDecl, eDecl], helperDecls, out, rawOut, outNoIn: out, t2Color: null, outVar: out, prophotoCs: null, prophotoDecls: null, prophotoFnDecls: null, prophotoParams: null, prophotoT2: null, cstar: cs };
  };
  const [kind, n, pair, tMin] = main.split(':');
  if (kind === 'oklab-1sec') return oklab1SecLane(n ? +n : 7);
  // Legacy oklab-2sec lane kept for explicit callers
  const oklab2SecCore = (n, pairWith = n < 6 && n !== 3 ? 'to' : 'te', tMin = n === 3 ? 0.616 : -0.008, spanIn = null, param = false, defInvU = null, hp = 'm') => {
    const isUnified6 = n === 6 && tMin < 0;
    const invUVal = isUnified6 ? 128 : tMin >= 0.5 ? 2 : tMin >= 0.25 ? 4 : 256;
    const span = n9(spanIn ?? (isUnified6 ? 1.024 : tMin >= 0.25 ? 1 - tMin : 0.96));
    const t0 = n9(tMin + 0.5 * span), w2Val = n9(span * S * W(n - 1));
    const tFloor = isUnified6 ? '0.008' : '0';
    const invU = param ? `var(--gamut--miu, ${defInvU ?? invUVal})` : invUVal;
    const w2 = param ? `var(--gamut--mw2, ${w2Val})` : w2Val;
    const helperDecls = [
      `--gamut--${hp}-at: l calc(a * alpha) calc(b * alpha) / alpha;`,
      `--gamut--${hp}-cl: ${LIN} ${cl} / alpha;`,
      `--gamut--${hp}-sc: calc(l / alpha / ${invU}) calc(a / (alpha * alpha)) calc(b / (alpha * alpha)) / alpha;`,
      `--gamut--${hp}-el: hypot(${param ? `2 * ${invU}` : 2 * invUVal} * alpha * l - 1, (4 * alpha - 2) * alpha * a, (4 * alpha - 2) * alpha * b);`,
      `--gamut--${hp}-st: sign(round(to-zero, ${n9(2 * AIM / BAND)} - ${n9(2 / BAND)} * var(--gamut--${hp}-el)));`,
    ];
    const atLab = (t) => `oklab(from color-mix(in oklab, var(--gamut--src), ${t}) var(--gamut--${hp}-at))`;
    const M0Lab = `oklab(from var(--gamut--src) l calc(a * ${t0}) calc(b * ${t0}) / ${t0})`;
    const testLab = (p) => `color-mix(in oklab, oklab(from color(from ${p} var(--gamut--${hp}-cl)) var(--gamut--${hp}-sc)), var(--gamut--n))`;
    const ELab = `var(--gamut--${hp}-el)`;
    const stepLab = `var(--gamut--${hp}-st)`;
    const nDecl = `--gamut--n: oklab(from var(--gamut--src) calc((1 - l) / ${invU}) calc(-1 * a) calc(-1 * b) / 1);`;
    const useParamSteps = param && n === 4;
    const m0Decl = useParamSteps ? `--gamut--m0: ${M0Lab};` : null;
    const chain = search({ n: n - 1, start: useParamSteps ? 'var(--gamut--m0)' : M0Lab,
      step: (t, k) => {
        const wStep = useParamSteps ? (k === 2 ? w2 : `${2 ** (2 - k)} * ${w2}`) : n9(span * S * W(k) / 2);
        return `oklab(from ${testLab(k ? atLab(t) : t)} none none none / calc(${unpack('alpha')} + ${wStep} * ${stepLab}))`;
      } });
    const eDecl = `--gamut--e: oklab(from ${testLab(atLab(chain.last))} calc(${ELab} / 2) calc(${unpack('alpha')}) none / 1);`;
    const other = atLab(`oklab(from var(--gamut--e) none none none / calc(clamp(${tFloor}, a + ${w2} * sign(${half(JND)} - l), 1)))`);
    const b1Decl = `--gamut--b1: color-mix(in oklab, var(--gamut--e), oklab(from ${testLab(other)} none none calc(${ELab} / 2) / none));`;
    // True-bracketing secant: b1 stores raw (e0/2, t0, e1/2) so var(--gamut--b1) never suffers 6-sig-fig %g truncation;
    // inline b1Pack packs (e0/2, e1/2) into 24-bit float32 in oklab's unbounded a channel so p1 and s2 compute identical t1.
    const e0v = `var(--gamut--${hp}-e0)`, e1v = '(mod(a, 4096) / 25000)';
    const uov = `var(--gamut--${hp}-uv)`, t1v = `var(--gamut--${hp}-t1)`;
    const deEps = param ? 'var(--gamut--mde, 0.000005)' : isUnified6 ? '0.00005' : invUVal > 4 ? '0.0002' : '0.000005';
    helperDecls.push(
      `--gamut--${hp}-pk: a calc(round(clamp(0, l, 0.16) * 25000) * 4096 + round(clamp(0, b, 0.16) * 25000)) none / 1;`,
      `--gamut--${hp}-e0: round(down, a / 4096, 1) / 25000;`,
      `--gamut--${hp}-uv: clamp(0, sign((${half(AIM)} - b) * (${half(AIM)} - ${e0v})), 1);`,
      `--gamut--${hp}-t1: round(clamp(${tFloor}, l + ${w2} * clamp(-1, (${half(AIM)} - ${e0v}) / max(0.000001, abs(${e1v} - ${e0v})), 1) * ${notInBand(e0v, half(JND - BAND), half(JND))}, 1), 0.002);`,
    );
    const b1Pack = `oklab(from var(--gamut--b1) var(--gamut--${hp}-pk))`;
    const p1 = atLab(`oklab(from ${b1Pack} none none none / calc(${t1v}))`);
    const e1Color = `oklab(from ${testLab(p1)} none none calc(${ELab} / 2) / none)`;
    const mix2 = `color-mix(in oklab, ${b1Pack}, ${e1Color})`;
    const trExpr = `(l + ${uov} * (clamp(${tFloor}, l + ${w2} * sign(${half(JND)} - ${e0v}), 1) - l))`;
    const deExpr = `${e0v} + ${uov} * (${e1v} - ${e0v}) - b`;
    const s2 = `oklab(from ${mix2} calc(0.5 + 0.5 * (${half(AIM)} - b) * ${notInBand('b', half(JND - BAND), half(JND))}) calc(499 * ${t1v} + ${trExpr} + 0.5) calc(${deExpr}) / 1)`;
    const t2Color = `oklab(from ${s2} none none calc(clamp(0.001, round(down, a, 1) / 500 + (mod(a, 1) - 0.5) * clamp(-1, (2 * l - 1) * sign(b) / max(0.000001, abs(b)), 1) * sign(max(0, abs(b) - ${deEps})), 1)) / none)`;
    const inFlag = `oklab(from ${testLab('oklab(from var(--gamut--src) l a b / 1)')} none calc(max(0, sign(${JND} - ${ELab}))) none / none)`;
    const wrapIn = (t2) => `oklab(from color-mix(in oklab, ${t2}, ${inFlag}) none none calc(max(b, a)) / none)`;
    const finishRaw = (cs) => clip(`oklab(from color-mix(in oklab, oklab(from var(--gamut--src) l a b / 0.001), oklab(from ${cs} none 0 0 / calc(0.001 / b - 0.001))) l a b / 1)`, 'none');
    const finish = (cs) => alphaLin(finishRaw(cs));
    const ppM0Decl = `--gamut--m0: ${atLab(`oklab(from ${testLab(M0Lab)} none none none / calc(${unpack('alpha')} + ${n9(span * S * W(0) / 2)} * ${stepLab}))`)};`;
    return { nDecl, m0Decl, ppM0Decl, eDecl, b1Decl, t2Color, wrapIn, finish, finishRaw, helperDecls };
  };
  // 'oklab-2sec:n[:pair[:tMin]]': the halvings' count, which bracket end the second secant pairs with, where t starts
  const oklab2SecLane = (n = 6, pairWith, tMin) => {
    const needPP = n < 6 || (tMin ?? 0) > 0;
    const sharePP = needPP && (pairWith === 'te' || pairWith === 'to');
    const baseInvU = (tMin ?? (n === 3 ? 0.616 : -0.008)) >= 0.5 ? 2 : (tMin ?? -0.008) >= 0.25 ? 4 : 128;
    const base = oklab2SecCore(n, pairWith, tMin, null, sharePP, baseInvU);
    const pp = needPP ? oklab2SecCore(5, 'out', -0.016, 1.024, true, baseInvU) : base;
    const fused = ['--gamut--n', '--gamut--e', '--gamut--b1'];
    const foldM0 = Boolean(sharePP && base.m0Decl);
    const decls = foldM0 ? [base.nDecl, base.m0Decl, base.eDecl, base.b1Decl] : [base.nDecl, base.eDecl, base.b1Decl];
    const t2Final = needPP ? base.t2Color : base.wrapIn(base.t2Color);
    const cstar = t2Final;
    const prophotoCs = needPP ? pp.wrapIn('var(--gamut--t2)') : null;
    const prophotoParams = sharePP ? '--gamut--miu: 256; --gamut--mw2: 0.032; --gamut--mde: 0.0002;' : null;
    const prophotoDecls = needPP ? (foldM0 ? [pp.ppM0Decl] : prophotoParams ? [pp.eDecl] : [pp.nDecl, pp.eDecl, pp.b1Decl]) : null;
    const prophotoFnDecls = needPP ? (foldM0 ? [base.nDecl, pp.ppM0Decl, base.eDecl, base.b1Decl] : [base.nDecl, pp.eDecl, base.b1Decl]) : null;
    const prophotoT2 = needPP && !prophotoParams ? pp.t2Color : null;
    return { regs: fused, fused, decls, helperDecls: base.helperDecls, out: base.finish(t2Final), rawOut: base.finishRaw(t2Final), outNoIn: base.finish(t2Final), t2Color: needPP ? base.t2Color : null, outVar: needPP ? base.finish('var(--gamut--cs, var(--gamut--t2))') : base.finish(t2Final), prophotoCs, prophotoDecls, prophotoFnDecls, prophotoParams, prophotoT2, cstar };
  };
  return oklab2SecLane(n ? +n : 6, pair || undefined, tMin ? +tMin : undefined);
}
export function seekStart(K, hp, digits = 9) {
  const u0 = K[0].h, groups = [], n9 = (x) => +x.toPrecision(digits);
  for (let i = 0; i < K.length - 1; i++) {
    const a = K[i], b = K[i + 1], ds = n9(b.s - a.s), ua = n9(a.h - u0), ub = n9(b.h - u0);
    if (!ds) continue;
    let body;
    if (ub - ua < 1e-9) body = `clamp(0, (h - ${ua}) * 100000, 1)`;
    else if (hp !== undefined && Math.floor(a.s) === 3 && Math.sqrt(Math.max(0, hp - a.h)) - Math.sqrt(Math.max(0, hp - b.h)) > 1e-6) {
      const z = (x) => Math.sqrt(Math.max(0, hp - x)), za = n9(z(a.h)), zb = n9(z(b.h));
      body = `progress(sqrt(max(0, ${n9(hp - u0)} - h)), ${za}, ${zb})`;
    } else body = `progress(h, ${ua}, ${ub})`;
    if (groups.length && groups.at(-1).ds === ds) groups.at(-1).terms.push(body);
    else groups.push({ ds, terms: [body] });
  }
  const expr = groups.map((g) => (g.terms.length > 1 ? `${g.ds} * (${g.terms.join(' + ')})` : `${g.ds} * ${g.terms[0]}`)).join(' + ');
  return { expr, h0: n9(u0) };
}
export const HEX_DS = 'none none none / calc(0.5 - clamp(-3, 0.001 * (mod(h - (c - 0.25) * 720 + 540, 360) - 180) / (mod(l * 360 - h + 540, 360) - 180), 3) / 8)';
export const HEX_BASE = 'var(--gamut--lin) calc(clamp(0, abs(r - 3) - 1, 1)) calc(clamp(0, 2 - abs(r - 2), 1) + clamp(0, r - 6, 1)) calc(clamp(0, 2 - abs(r - 4), 1) + clamp(0, -1 * r, 1)) / 1';
export const HEX_TPLS = [
  '--gamut--hx-ds: none none none / calc(0.5 - clamp(-3, 0.001 * (mod(h - (c - 0.25) * 720 + 540, 360) - 180) / (mod(l * 360 - h + 540, 360) - 180), 3) / 8);',
  '--gamut--hx-d: var(--gamut--lin) calc(r + 0.001) 0 0 / 1;',
  `--gamut--ad-hx0: ${HEX_BASE};`,
];
export function hexBody(A = 0, light = 0.5, P = null, { invB = null } = {}) {
  return ['clamp(0, abs(r - 3) - 1, 1)', 'clamp(0, 2 - abs(r - 2), 1) + clamp(0, r - 6, 1)', 'clamp(0, 2 - abs(r - 4), 1) + clamp(0, -1 * r, 1)']
    .map((e) => (light === 0.5 ? e : invB ? `1 - ${invB} * (1 - (${e}))` : typeof A === 'string' ? `${A} + (1 - ${A}) * (${e})` : `${A} + ${n9(1 - A)} * (${e})`))
    .map((e) => (P === 0.5 ? `sqrt(${e})` : P ? `pow(calc(${e}), ${P})` : `calc(${e})`))
    .join(' ');
}
export function hexagon(t, A, LIN = 'var(--gamut--lin)', D = 0.001, P = null, hxVar = null, dsVar = null) {
  // the hexagon is written for s in [-1, 7], no mod()
  const hex = (s, light) => [`clamp(0, abs(${s} - 3) - 1, 1)`, `clamp(0, 2 - abs(${s} - 2), 1) + clamp(0, ${s} - 6, 1)`, `clamp(0, 2 - abs(${s} - 4), 1) + clamp(0, -1 * ${s}, 1)`]
    .map((e) => (light === 0.5 ? e : typeof A === 'string' ? `${A} + (1 - ${A}) * (${e})` : `${A} + ${n9(1 - A)} * (${e})`))
    // P: each channel to the power P (0.5 -> sqrt(), zero pow()), so s runs along an edge in (about) linear light where LIN is encoded
    .map((e) => (P === 0.5 ? `sqrt(${e})` : P ? `pow(calc(${e}), ${P})` : `calc(${e})`));
  const useTpls = Boolean(dsVar && D === 0.001 && LIN === 'var(--gamut--lin)');
  const E = (st, light, d = 0) => (hxVar && useTpls
    ? `color(from color(from ${d ? `color(from ${st} var(--gamut--hx-d))` : st} var(--gamut--ad-hx0)) var(${hxVar}))`
    : hxVar
      ? `color(from ${d ? `color(from ${st} ${LIN} calc(r + ${d}) 0 0 / 1)` : st} ${LIN} var(${hxVar}) / 1)`
      : `color(from ${st} ${LIN} ${hex(d ? `(r + ${d})` : 'r', light).join(' ')} / 1)`);
  // the color's hue minus the point's, and the second point's minus the point's
  const e1 = '(mod(h - (c - 0.25) * 720 + 540, 360) - 180)', de = '(mod(l * 360 - h + 540, 360) - 180)';
  // a Newton step: the two points' hues and the color's in one color, the step (within +-3) in a relative color's
  // alpha, read into a linear channel beside s
  const step = (st, light) => {
    const z = `color-mix(in oklch, color-mix(in oklch, oklch(from ${E(st, light)} none none h / 1), oklch(from ${E(st, light, D)} calc(h / 360) none none / none)), ${t})`;
    const ds = dsVar && D === 0.001
      ? `oklch(from ${z} var(${dsVar}))`
      : `oklch(from ${z} none none none / calc(0.5 - clamp(-3, ${D} * ${e1} / ${de}, 3) / 8))`;
    return `color(from color-mix(in ${LIN}, color(from ${st} ${LIN} r none none / 1), color(from ${ds} ${LIN} none alpha none / none)) ${LIN} calc(r + 8 * g - 4) 0 0 / 1)`;
  };
  // s's start from a target's knots (--gamut--ad-s, the knots' first hue --gamut--ad-h0 subtracted from the hue first)
  const start = (src, k0, kh) => `color(from oklch(from oklch(from ${src} 0.5 0.1 calc(h - ${kh})) 0.5 0.1 h / calc((${k0} + 1) / 8)) ${LIN} calc(8 * alpha - 1) 0 0 / 1)`;
  return { E, step, start };
}
// A target's knots for the cusp's start (seeker/start.mjs's knots(sp, 0.5, 2), any space): two a region, equally spaced in
// s, with their hues (Color.js 0.7.1); the cyan-blue edge stops where its hue, rising to a peak, reaches blue's own (the
// part past the peak folds back: sRGB 264.208 to 264.052, rec2020 245.284 to 245.067, prophoto-rgb 206.03 to 197.61),
// and the peak's hue gives that edge its square-root scale. The hexagon is the one CSS writes: in linear light where
// CSS Color 4 has a linear form (sRGB, Display P3), else in the encoded channels (rec2020 by BT.2020's curve, as the
// engines encode it). Returns the custom properties adaptive() reads, with the transfer's exponent g (1 in linear light).
export const ADAPTIVE_TARGETS = { srgb: 'srgb-linear', 'display-p3': 'p3-linear', rec2020: '--rec2020-oetf', 'a98-rgb': 'a98rgb', 'prophoto-rgb': 'prophoto' };
// Pruned zero-sqrt() cusp-start knot tables verified against all 1,440 hues (0.25 deg step) after 2 Newton steps:
// strictly lower hue error than the unpruned tables across all 5 targets (srgb 0.040 deg, display-p3 0.133 deg,
// rec2020 0.043 deg, a98-rgb p=0.5 0.036 deg, prophoto-rgb outside [192.5, 225] fold 0.078 deg; blue corner 264.052 preserved).
const PRUNED_KNOTS = {
  'srgb|1': {
    h0: 29.234,
    s: '0.75 * progress(h, 0, 70.1) + 1.75 * progress(h, 70.1, 136) + 1.46 * progress(h, 136, 234.82) + 0.042 * max(0, sign(h - 234.82)) + 0.5 * progress(h, 234.82, 283) + 1 * progress(h, 283, 316) + 0.5 * progress(h, 316, 360)',
  },
  'rec2020|1': {
    h0: 24.2,
    s: '0.25 * progress(h, 0, 5.94) + 1 * progress(h, 5.94, 106) + 0.5 * (progress(h, 106, 126) + progress(h, 126, 132)) + 1.4 * progress(h, 132, 215) + 0.215 * progress(h, 215, 221) + 0.139 * max(0, sign(h - 221)) + 1 * (progress(h, 221, 312) + progress(h, 312, 360))',
  },
  'a98-rgb|0.5': {
    h0: 29.234,
    s: '0.75 * progress(h, 0, 70.1) + 1.75 * progress(h, 70.1, 136) + 1.46 * progress(h, 136, 234.82) + 0.042 * max(0, sign(h - 234.82)) + 0.5 * progress(h, 234.82, 283) + 1 * progress(h, 283, 316) + 0.5 * progress(h, 316, 360)',
  },
  'prophoto-rgb|1': {
    h0: 19.58,
    s: '0.25 * progress(h, 0, 5.53) + 0.75 * progress(h, 5.53, 83.4) + 0.875 * progress(h, 83.4, 132) + 0.25 * progress(h, 132, 134) + 0.995 * progress(h, 134, 173) + 0.52 * max(0, sign(h - 173)) + 0.54 * progress(h, 173, 178.4) + 0.07 * progress(h, 178.4, 180.6) + 0.125 * progress(h, 180.6, 252) + 0.375 * progress(h, 252, 305) + 1 * progress(h, 305, 352) + 0.25 * progress(h, 352, 360)',
  },
};
export function adaptiveConstants(target, p = 1) {
  const key = `${target}|${p}`;
  const cached = PRECOMPUTED_ADAPTIVE[key] ?? (target === 'a98-rgb' && p === 0.5 ? PRECOMPUTED_ADAPTIVE['a98-rgb|0.454706927'] : null);
  if (cached) return { ...cached, p, ...(PRUNED_KNOTS[key] ?? {}) };
  const C0 = createRequire(import.meta.url)('colorjs.io'), Color = C0.default ?? C0, space = ADAPTIVE_TARGETS[target];
  const hex = (s) => [Math.min(1, Math.max(0, Math.abs(s - 3) - 1)), Math.min(1, Math.max(0, 2 - Math.abs(s - 2))), Math.min(1, Math.max(0, 2 - Math.abs(s - 4)))].map((e) => e ** p);
  const at = (s) => new Color(space, hex(((s % 6) + 6) % 6)).to('oklch').coords[2];
  let hp = -1, top = 3; for (let s = 3.5; s <= 4; s += 1e-5) { const h = at(s); if (h > hp) { hp = h; top = s; } }
  // the cyan-blue edge's hue past its peak: down to blue's (sRGB), or below it and back up (prophoto-rgb: from 206.0
  // at s 3.49 to 192.6 at 3.65, then 197.6 at blue). The knots follow each hue's last pass, the most chroma: the edge
  // to s4, where it first reaches the dip's hue, then from the dip (prophoto-rgb's first pass, chroma 0.44 at 195 for
  // its third's 1.47, an audit, 2026-10-28)
  // (a dip under 0.01 degrees, Display P3's and a98-rgb's last 1e-5 before blue, is none)
  const hb = at(4); let hd = hb, sd = 4; for (let s = top; s < 4; s += 1e-5) { const h = at(s); if (h < hd) { hd = h; sd = s; } }
  if (hd > hb - 0.01) { hd = hb; sd = 4; }
  let s4 = top;
  if (!(at(top) <= hd)) { let lo = 3, hi = top; for (let i = 0; i < 60; i++) { const m = (lo + hi) / 2; if (at(m) < hd) lo = m; else hi = m; } s4 = lo; }
  // two knots a region; prophoto-rgb's hues bend more along its edges: 8 (with 2 or 4, 6 and 4 of 68 of its colors in
  // test/adaptive-check.mjs were off, by up to 234/255; with 8, none outside 192.5-225deg, where the check sets them apart)
  const K = [], M = target === 'prophoto-rgb' ? 8 : 2;
  for (let r = 0; r < 6; r++) {
    const end = r === 3 ? s4 : r + 1;
    for (let j = 0; j < M; j++) { const s = r + ((end - r) * j) / M; K.push({ s, h: at(s) }); }
    if (r === 3) K.push({ s: s4, h: at(s4) });
    if (r === 3 && sd < 4) for (let j = 0; j < M; j++) { const s = sd + ((4 - sd) * j) / M; K.push({ s, h: j ? at(s) : at(s4) }); }
  }
  K.push({ s: 6, h: at(0) + 360 });
  for (let i = 1; i < K.length; i++) if (K[i].h < K[i - 1].h - 1) K[i].h += 360;
  // 3 digits for a98-rgb p=0.5 (matches srgb/rec2020 precomputed precision; 0/720 > 0.05 deg in Node), 6 elsewhere
  const c = seekStart(K, hp, target === 'a98-rgb' ? 3 : 6);
  // m0..m8: Oklab's LMS to the target's linear light, row by row, for the steps (adaptive()): column k is the target's
  // linear channels of the color whose LMS is the k-th unit vector, its OKLab that column of CSS Color 4's LMS to OKLab
  const LMS_OK = [[0.2104542683093140, 0.7936177747023054, -0.0040720430116193], [1.9779985324311684, -2.4285922420485799, 0.4505937096174110], [0.0259040424655478, 0.7827717124575296, -0.8086757549230774]];
  const LIN = { srgb: 'srgb-linear', 'display-p3': 'p3-linear', rec2020: 'rec2020-linear', 'a98-rgb': 'a98rgb-linear', 'prophoto-rgb': 'prophoto-linear' }[target];
  const cols = [0, 1, 2].map((k) => new Color('oklab', LMS_OK.map((r) => r[k])).to(LIN).coords);
  const m = Object.fromEntries([0, 1, 2].flatMap((j) => [0, 1, 2].map((k) => [`m${3 * j + k}`, +cols[k][j].toPrecision(8)])));
  // n0..n8: its inverse, the target's linear light to LMS (column j: the LMS of the target's j-th primary)
  const OK_LMS = [[1, 0.3963377773761749, 0.2158037573099136], [1, -0.1055613458156586, -0.0638541728258133], [1, -0.0894841775298119, -1.2914855480194092]];
  const prim = [0, 1, 2].map((j) => { const lab = new Color(LIN, [0, 1, 2].map((i) => +(i === j))).to('oklab').coords; return OK_LMS.map((r) => (r[0] * lab[0] + r[1] * lab[1] + r[2] * lab[2]) ** 3); });
  const n = Object.fromEntries([0, 1, 2].flatMap((k) => [0, 1, 2].map((j) => [`n${3 * k + j}`, +prim[j][k].toPrecision(8)])));
  return { s: c.expr, h0: c.h0, p, ...m, ...n };
}

// --gamut-method: adaptive. Björn Ottosson's gamut_clip_adaptive_L0_L_cusp (alpha 0.05, bottosson.github.io/posts/gamutclipping/,
// his published code), for any RGB target: in OKLab at the color's own hue, the point where the segment from (L0, 0) to
// the color (L, C) leaves the gamut. L0 = Lcusp + k Ld / (e1 + sqrt(e1^2 - 2 k |Ld|)) (his 0.5 sgn(Ld) (e1 - sqrt(...))
// without the cancellation: Chrome computes each operation in 32 bits), Ld = L - Lcusp, k = 2 (Ld > 0 ? 1 - Lcusp :
// Lcusp), e1 = k / 2 + |Ld| + alpha C / k. His find_cusp and find_gamut_intersection are fits to sRGB; here the cusp is
// found on the target's own hexagon (hexagon() above), and the exit as he finds it: the triangle black, cusp, white
// first (the line from black to the cusp is the gamut's lower edge in any RGB space, as a ray from black in OKLab is one in
// linear light: there it is exact), then three Newton steps on the target's linear channels, each toward the bound it
// moves to (his are Halley steps on sRGB's own matrix). Only hue is kept: lightness moves toward L0 and chroma drops.
// Every number rides in channels; alpha carries them only inside nested relative colors (Firefox rounds it through
// registers and color-mix()) or where a few digits do. The segment's point at chroma tau is (L0 + tau q, tau), q = (L -
// L0) / C, held as oklab(L0, tau, q). In gamut (its clip within deltaEOK 0.0005), the color; L >= 1 white, L <= 0 black
// (CSS Color 4 §14.2.2's ends); else the exit, clipped. test/adaptive-check.mjs measures it against the exit bisected in
// Color.js at a cusp found numerically, to all five targets: worst 1.67/255 (2026-11-23).
//
// An input that stays text (currentColor) is written out in every register that reads it, nested var()s and all, and
// WebKit 26.4 drops a value past 65,535 tokens: so the cusp is read once, by p0, and each step names the step before and p0 once,
// 58,510 tokens at the output (Chrome 155's substituted text). WebKit writes such a value's numbers at 6 decimals
//: no constant under 0.000001.
export function adaptive(LIN = 'var(--gamut--lin)', ALPHA = 0.05, AD_STEPS = 3, { dsVar = null, cl = 'clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1)' } = {}) {
  const v = (x) => `var(--gamut--ad-${x})`, regs = [], decls = [];
  const R = (x, e) => { regs.push(`--gamut--ad-${x}`); decls.push(`--gamut--ad-${x}: ${e};`); };
  const U = (x, e) => { decls.push(`--gamut--ad-${x}: ${e};`); };
  // the hexagon's channels via sqrt() for a98-rgb (zero pow(), 0.17/255 worst error)
  cusp(R, LIN, 'var(--gamut--ad-p, 1)', '--gamut--ad-hx', dsVar, U);
  // p0, (L0, tau, q), from one color: (L, C, Lcusp) as OKLab channels, Ccusp in alpha as Ccusp / (1 + Ccusp).
  // Hoist k and e1 as channel macros so L0 evaluates 1x k / 1x e1 in text instead of 7x k / 3x e1.
  const G = `color-mix(in oklab, oklab(from var(--gamut--src) l calc(hypot(a, b)) none / none), oklab(from ${v('c')} none none l / calc(hypot(a, b) / (1 + hypot(a, b)))))`;
  const Ld = '(l - b)';
  const L0 = `(b + var(--gamut--ad-k) * ${Ld} / (var(--gamut--ad-e1) + sqrt(max(0, var(--gamut--ad-e1) * var(--gamut--ad-e1) - 2 * var(--gamut--ad-k) * abs(${Ld})))))`;
  const G1 = `oklab(from ${G} calc(var(--gamut--ad-l0)) calc((l - var(--gamut--ad-l0)) / a) calc(b * (1 - alpha) / alpha) / alpha)`;
  const G2 = `oklab(from ${G1} l calc(min(l / max(0.000001, b - a), (1 - l) / max(0.000001, (1 - alpha) / alpha - b + a))) a / none)`;
  const G3 = `color-mix(in oklab, ${G2}, oklab(from var(--gamut--src) none none none / calc(0.5 + 0.5 * hypot(a, b) / (1 + hypot(a, b)))))`;
  U('vh', 'oklch(from var(--gamut--src) none none h / none)');
  R('p0', `oklab(from ${G3} l calc(min(a, (2 * alpha - 1) / max(0.000001, 2 - 2 * alpha))) b / 1)`);
  U('lq', `oklab(from ${v('p0')} l none b / 1)`);
  U('sc', 'oklch(from var(--gamut--src) clamp(0, l, 1) calc(c * clamp(0, sign(l * (1 - l)), 1)) h)');
  // Direct OKLab -> LMS cube-root Newton steps (zero pow(), zero cbrt(), zero RGB roundtrips on all 5 targets):
  // White-point identity (sum_k m_{jk} = 1 on every RGB gamut) eliminates oc0, oc3, oc6 (6 vars instead of 9 per target).
  const C = (j) => `((1 - var(--gamut--oc${3 * j + 1}) - var(--gamut--oc${3 * j + 2})) * a * a * a + var(--gamut--oc${3 * j + 1}) * l * l * l + var(--gamut--oc${3 * j + 2}) * b * b * b)`;
  // D_j = C_j - L0 * S_j
  const D = (j) => `((1 - var(--gamut--oc${3 * j + 1}) - var(--gamut--oc${3 * j + 2})) * a * a * (a - alpha) + var(--gamut--oc${3 * j + 1}) * l * l * (l - alpha) + var(--gamut--oc${3 * j + 2}) * b * b * (b - alpha))`;
  const moves = [0, 1, 2].flatMap((j) => [`(1 - var(--gamut--ad-c${j})) / max(var(--gamut--ad-d${j}), 0.000001)`, `-1 * var(--gamut--ad-c${j}) / min(var(--gamut--ad-d${j}), -0.000001)`]);
  const RM = `clamp(-0.25, min(${moves.join(', ')}) / 3, 6)`;
  // Zero-sum chroma rows of LMS->OKLab (white (1,1,1) has a=b=0) drop 2 coefficients (-2.42859, 0.782772) exactly.
  const tau = `hypot(1.978 * (a - l) + 0.45059 * (b - l), 0.025904 * (a - l) - 0.80868 * (b - l))`;
  const helperDecls = [
    '--gamut--ad-k: (2 * (b + clamp(0, sign(l - b), 1) * (1 - 2 * b)));',
    `--gamut--ad-e1: (0.5 * var(--gamut--ad-k) + abs(l - b) + ${ALPHA} * a / var(--gamut--ad-k));`,
    `--gamut--ad-l0: ${L0};`,
    '--gamut--ad-lp: calc(l - 0.10556 * a - 0.063854 * b) calc(l + 0.39634 * a + 0.2158 * b) calc(l - 0.089484 * a - 1.2915 * b);',
    ...[0, 1, 2].map((j) => `--gamut--ad-c${j}: ${C(j)};`),
    ...[0, 1, 2].map((j) => `--gamut--ad-d${j}: ${D(j)};`),
    `--gamut--ad-rm: calc(${tau} * (1 + ${RM}));`,
    '--gamut--ad-pt: calc(l + a * b) a 0 / calc(0.5 + 0.5 * l);',
  ];
  const point = (P) => `color-mix(in oklch, oklch(from oklab(from ${P} var(--gamut--ad-pt)) l c none / alpha), ${v('vh')})`;
  const lpOf = (P, a = 'calc(2 * alpha - 1)') => `oklab(from ${point(P)} var(--gamut--ad-lp) / ${a})`;
  const adStep = (prev, clampC) => {
    const lp = lpOf(prev);
    const t = `oklab(from ${lp} none var(--gamut--ad-rm) none / none)`;
    const next = clampC ? `oklab(from color-mix(in oklab, ${t}, oklab(from var(--gamut--src) none none calc(hypot(a, b)) / none)) none calc(min(a, b)) none / none)` : t;
    return `color-mix(in oklab, ${v('lq')}, ${next})`;
  };
  // One Newton step from the triangle exit already holds sRGB (0.11/255) and Display P3 (0.27) well within 2/255;
  // only wide targets (rec2020/a98-rgb/prophoto-rgb) need steps 2-3. p1 and p2 are single-use so they stay unregistered.
  U('p1', adStep(v('p0'), false));
  const p2Expr = adStep(v('p1'), false), p3Expr = adStep(v('p2'), true);
  regs.push('--gamut--ad-p3');
  const pFinal = 'var(--gamut--ad-pf, var(--gamut--ad-p1))';
  // Chrome 158's oklch -> a98-rgb matrix adds ~2e-5 linear on b near yellow; encode exit directly from lp(pFinal) via
  // exact a98-rgb OETF alpha^(256/563) via exp/log (0 pow(), drops --gamut--ad-ao rational helper and 3 sqrt() calls).
  const a98Lp = lpOf(pFinal, 1);
  const a98Ch = (j) => `color(from oklab(from var(--gamut--ad-lpf) 0 0 0 / calc(var(--gamut--ad-c${j}))) a98-rgb ${[0, 1, 2].map((i) => (i === j ? 'calc(exp(0.45471 * log(max(1e-30, alpha))))' : 'none')).join(' ')} / ${j ? 'none' : 1})`;
  const a98Exit = `color-mix(in a98-rgb, color-mix(in a98-rgb, ${a98Ch(0)}, ${a98Ch(1)}), ${a98Ch(2)})`;
  const src = v('sc');
  U('of', `oklab(from color-mix(in oklab, color(from ${src} ${LIN} ${cl} / 1), oklab(from ${src} calc(1 - l) calc(-1 * a) calc(-1 * b) / 1)) none none none / calc(clamp(0, sign(hypot(l - 0.5, a, b) - 0.00025), 1)))`);
  const mapped = `color-mix(in ${LIN}, color-mix(in ${LIN}, color(from ${src} ${LIN} ${cl} / none), color(from ${v('of')} ${LIN} none none none / calc(1 - alpha))), color-mix(in ${LIN}, color(from var(--gamut--ad-ex, ${point(pFinal)}) ${LIN} ${cl} / none), color(from ${v('of')} ${LIN} none none none / alpha)))`;
  return { regs, decls, helperDecls, p2Expr, p3Expr, a98Lp, a98Exit, rawOut: mapped, out: alphaLin(`color(from ${mapped} ${LIN} r g b / none)`) };
}
// The hue's cusp on the target's hexagon of edges (hexagon() above), as adaptive() and edgeSeeker() both find it:
// --gamut--ad-t (the color's hue as 0.25 + h / 720, unregistered), s from the target's knots (--gamut--ad-s, --gamut--ad-h0),
// two Newton steps, and the cusp --gamut--ad-c (unregistered: read once by adaptive p0 and twice from registered s2 by edgeSeeker).
export function cusp(R, LIN, P = null, hxVar = '--gamut--ad-hx', dsVar = null, U = R) {
  const v = (x) => `var(--gamut--ad-${x})`, { E, step, start } = hexagon(v('t'), 0, LIN, 0.001, P, hxVar, dsVar);
  U('t', 'oklch(from var(--gamut--src) none calc(0.25 + h / 720) none / none)');
  R('s0', start('var(--gamut--src)', v('s'), v('h0')));
  R('s1', step(v('s0'), 0.5));
  R('s2', step(v('s1'), 0.5));
  U('c', `oklch(from ${E(v('s2'), 0.5)} l c h / 1)`);
}

// --gamut-method: ray-trace. CSS Color 4 §14.2.5-6, Ray Trace, in "the linear-light form of destination", for any RGB
// destination: sRGB and Display P3 in their own linear spaces; rec2020, a98-rgb and prophoto-rgb, which have no linear
// form CSS parses (in their encoded channels the rays landed up to 81/255 off), with srgb-linear carrying the points and
// the target's linear channels read from it by its matrix where a face is tested (secRows(): --gamut--sec-r, -g, -b and
// --gamut--dist, as .screen-edge reads them; unset, the channels themselves). A ray's points are affine in either, and
// the anchor's grey is (L^3, L^3, L^3) in both (each target's white is srgb-linear's 1 1 1), so only the face tests take
// the matrix; the far point is --gamut--rk (2; 4 there, past the target cube's diameter in srgb-linear, prophoto-rgb's
// 3.55) along the ray, and the last clip is in --gamut--clip (the target itself: a clip in encoded channels clips as one
// in linear light would). A ray from
// the color's grey at its own lightness through the color to where it leaves the cube, the exit corrected to the color's
// OkLCh lightness and hue, four rays, the anchor moved to a corrected point strictly inside after rays 1 and 2, the last
// exit clipped; in gamut (to 2e-5 in linear light), the color; L >= 1 white, L <= 0 black. A ray from the achromatic
// anchor is one relative color (L^3 in alpha); a ray from a moved anchor takes its faces' exits as differences of logs
// in two color-mix()es, and the exit as the anchor A and a far point F mixed with weights in alpha (Firefox: channel by
// channel, no alpha weights); the anchors are held as chroma; inside margin 1e-5, above the registers' 6 digits (within
// 1/255 of the spec's 1e-6). Its input's chroma is capped at 100, not 4: the ray's direction still moves past 4 (Color.js


// declarations, Firefox's, its input and the output.
const RAY_CAP = 100;
export function rayTrace(LIN = 'var(--gamut--lin)', CLIP = `var(--gamut--clip, ${LIN})`, { cl = 'clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1)' } = {}) {
  const regs = [], decls = [], fnDecls = [], xs = ['r', 'g', 'b'], r = (n) => `--gamut--ray-${n}`, v = (n) => `var(${r(n)})`;
  const R = (n, e, fnE = e) => { regs.push(r(n)); decls.push(`${r(n)}: ${e};`); if (fnE !== null) fnDecls.push(`${r(n)}: ${fnE};`); };
  const Udecl = (n, e, fnE = e) => { decls.push(`${r(n)}: ${e};`); if (fnE !== null) fnDecls.push(`${r(n)}: ${fnE};`); };
  const SX = X, inside = `sign(max(0, ${DIST} - 0.00001))`, XS = `${X.r}, ${X.g}, ${X.b}`, K = 'var(--gamut--rk, 2)';
  // every channel of the achromatic anchor is the same (alpha), so the largest 1 / T over the six faces is
  // max((max(r, g, b) - alpha) / (1 - alpha), (alpha - min(r, g, b)) / alpha), in the target's linear channels
  const U = `max((max(${XS}) - alpha) / (1 - alpha), (alpha - min(${XS})) / alpha)`;
  decls.push(`--gamut--ray-u: ${U};`, `--gamut--ray-g: ${LIN} ${xs.map((x) => `calc(alpha + (${x} - alpha) / var(--gamut--ray-u))`).join(' ')} / 1;`);
  fnDecls.push(`--gamut--ray-u: ${U};`, `--gamut--ray-g: ${LIN} ${xs.map((x) => `calc(alpha + (${x} - alpha) / var(--gamut--ray-u))`).join(' ')} / 1;`);
  // Collapse all 4 target-matrix log templates (ldp/ldn/lau/lal) into ONE --gamut--ray-log via linear white-point
  // symmetry: M(-D) = -M(D) and M(1 - AL) = 1 - M(AL) identically for every target matrix whose rows sum to 1.
  // Keep only 4+-use macros so Brotli back-references match d2/d3, s2/s3, x2/x3 cleanly without extra --gamut--cXX entropy.
  const helperDecls = [
    `--gamut--ray-neg: ${LIN} calc(-1 * r) calc(-1 * g) calc(-1 * b) / 1;`,
    `--gamut--ray-1m: ${LIN} calc(1 - r) calc(1 - g) calc(1 - b) / 1;`,
    `--gamut--ray-u1: ${LIN} ${xs.map((x) => `calc(${x} / max(0.000001, hypot(r, g, b)))`).join(' ')} / 1;`,
    `--gamut--ray-log: ${LIN} ${xs.map((x) => `log(max(0.001, ${SX[x]} * 1e9))`).join(' ')} / 1;`,
    `--gamut--ray-lt: clamp(-25, 2 * min(r, g), log(${K}));`,
    `--gamut--ray-dl: ${LIN} ${xs.map((x) => `calc(log(max(0.000001, abs(${x}))) + 120 * max(0, -1 * sign(${x})))`).join(' ')} / 1;`,
    `--gamut--ray-eh: ${LIN} ${xs.map((x) => `calc(sign(20 - ${x}) * exp(2 * ${x} - 60 + 60 * sign(20 - ${x})))`).join(' ')} / 1;`,
    `--gamut--ray-2x: ${LIN} calc(2 * r) calc(2 * g) calc(2 * b) / 1;`,
  ];
  const grey = (P) => `color(from oklch(from ${P} l c h / calc(l * l * l)) var(--gamut--ray-g))`;
  const correct = (X) => `color-mix(in oklch, ${v('lh')}, oklch(from ${X} none c none / 1))`;
  const genSteps = (A, P, AL, D, S, useTpls = false) => {
    const alExpr = `color(from ${A} ${LIN} r g b / 1)`;
    const dExpr = useTpls
      ? `color(from color-mix(in ${LIN}, color(from ${P} ${LIN} r g b / 1), color(from ${AL} var(--gamut--ray-neg))) var(--gamut--ray-u1))`
      : `color(from color-mix(in ${LIN}, color(from ${P} ${LIN} r g b / 1), color(from ${AL} ${LIN} calc(-1 * r) calc(-1 * g) calc(-1 * b) / 1)) ${LIN} ${xs.map((x) => `calc(${x} * 1e9 / max(0.001, hypot(r, g, b) * 1e9))`).join(' ')} / 1)`;
    const ld = (neg) => (useTpls
      ? `color(from color(from ${neg ? `color(from ${D} var(--gamut--ray-neg))` : D} var(--gamut--ray-log)) var(--gamut--ray-neg))`
      : `color(from ${D} ${LIN} ${xs.map((x) => `calc(-1 * log(max(0.001, ${neg}${SX[x]} * 1e9)))`).join(' ')} / 1)`);
    const la = (up) => (useTpls
      ? `color(from ${up ? `color(from ${AL} var(--gamut--ray-1m))` : AL} var(--gamut--ray-log))`
      : `color(from ${AL} ${LIN} ${xs.map((x) => (up ? `log(max(0.001, (1 - ${SX[x]}) * 1e9))` : `log(max(0.001, ${SX[x]} * 1e9))`)).join(' ')} / 1)`);
    const mu = `color-mix(in ${LIN}, ${la(true)}, ${ld('')})`, ml = `color-mix(in ${LIN}, ${la(false)}, ${ld('-1 * ')})`;
    const sRaw = `color-mix(in ${LIN}, color(from ${mu} ${LIN} calc(min(r, g, b)) none none / 1), color(from ${ml} ${LIN} none calc(min(r, g, b)) none / none))`;
    // Log-product ray step: S holds log(t) across all 3 channels (0 exp, 0 alpha rounding -> eliminates Firefox Xff override!)
    const sExpr = `color(from ${sRaw} ${LIN} var(--gamut--ray-lt) var(--gamut--ray-lt) var(--gamut--ray-lt) / 1)`;
    const scOne = `color(from color-mix(in ${LIN}, color(from ${D} var(--gamut--ray-dl)), ${S}) var(--gamut--ray-eh))`;
    const X = `color(from color-mix(in ${LIN}, ${AL}, ${scOne}) var(--gamut--ray-2x))`;
    return { alExpr, dExpr, sExpr, X, Xff: X, Xfn: X };
  };
  const general = (A, P, k, regAl = true) => {
    const g = genSteps(A, P, v(`al${k}`), v(`d${k}`), v(`s${k}`), true);
    if (regAl) R(`al${k}`, g.alExpr, null); else Udecl(`al${k}`, g.alExpr, null);
    R(`d${k}`, g.dExpr, null);
    Udecl(`s${k}`, g.sExpr, null);
    return g;
  };
  const rg = genSteps('var(--gamut--rg-a)', 'var(--gamut--rg-p)', 'var(--gamut--rg-al)', 'var(--gamut--rg-d)', 'var(--gamut--rg-s)', true);
  const rayGenFn = [
    compileHelperFunction({
      fnName: '--gamut--ray-gen',
      args: ['--gamut--rg-a', '--gamut--rg-p'],
      registers: [
        { name: '--gamut--rg-d', syntax: '<color>', initial: 'transparent' },
      ],
      steps: [
        { name: '--gamut--rg-al', expr: rg.alExpr },
        { name: '--gamut--rg-d', expr: rg.dExpr },
        { name: '--gamut--rg-s', expr: rg.sExpr },
      ],
      result: rg.Xfn,
      returnType: null,
      paramSteps: true,
    }),
    compileHelperFunction({
      fnName: '--gamut--ray-gen2',
      args: ['--gamut--rg2-a', '--gamut--rg2-p'],
      result: '--gamut--ray-gen(var(--gamut--rg2-a), var(--gamut--rg2-p))',
      returnType: null,
    }),
  ].join('\n');
  // Below lightness 0.015 the input is its grey: within 0.01/255 in linear light of Color.js 0.7.1's raytrace to sRGB,
  // Display P3, rec2020 and a98-rgb (every color there is that dark), where WebKit 26.4's rays from so dark an anchor
  // ran parallel to a face and exited at a primary (oklch(0.008 0.1 260) came out full blue, 42 of 252 colors at L
  // 0.006 to 0.02 more than 0.05 off: an audit, 2026-10-31)
  const src = `--gamut--src: oklch(from var(--gamut--in0) clamp(0, l, 1) calc(min(c, ${RAY_CAP}) * clamp(0, sign(l * (1 - l)), 1) * sign(max(0, l - 0.015))) h / none);`;
  Udecl('lh', 'oklch(from var(--gamut--src) l none h / none)');
  Udecl('p1', correct(grey('var(--gamut--src)')));
  R('a1', `color-mix(in oklch, ${v('lh')}, oklch(from color(from ${v('p1')} ${LIN} r g b / ${inside}) none calc(c * alpha) none / 1))`);
  R('p2', correct(grey(v('p1'))));
  const g2 = general(v('a1'), v('p2'), 2, false);
  Udecl('x2', g2.X, `--gamut--ray-gen(${v('a1')}, ${v('p2')})`);
  const q = `color-mix(in oklch, oklch(from ${v('a1')} c none none / none), oklch(from color(from ${v('p2')} ${LIN} r g b / calc(0.5 + 0.5 * ${inside})) none c none / alpha))`;
  const a2 = `color-mix(in oklch, ${v('lh')}, oklch(from ${q} none calc(l + (c - l) * (2 * alpha - 1)) none / 1))`;
  const g3 = general(a2, correct(v('x2')), 3, false);
  Udecl('x3', g3.X, `--gamut--ray-gen2(${a2}, ${correct(v('x2'))})`);
  // in gamut (within 2e-5 in linear light, as .fit-screen), or achromatic, the input; else the last intersection; both
  // clipped. An achromatic input counts as in gamut by its chroma, carried in alpha: at L = 1 Chrome converts white a hair
  // past 1, and its ray from the anchor through itself has no length (oklch(1 0.2 120) came out #ecff00, a review, 2026-10-27)
  const fits = `max(alpha, sign(max(0, ${DIST} + 0.00002)))`;
  Udecl('fit', fits);
  // the flag from the linear channels; the clip, and the output, in CLIP (out of srgb-linear and back, a channel
  // clipped to 0 came back 4e-5 off, 2.5/255 in a98-rgb's power curve)
  const sc = 'oklch(from var(--gamut--src) l c h / calc(1 - sign(c)))';
  const flag = (a) => `color(from ${sc} ${LIN} r g b / ${a})`;
  const mapped = `color-mix(in ${CLIP}, color(from ${flag(v('fit'))} ${CLIP} ${cl} / alpha), color-mix(in ${CLIP}, color(from ${v('x3')} ${CLIP} ${cl} / none), color(from ${flag(`calc(1 - ${v('fit')})`)} ${CLIP} none none none / alpha)))`;
  return { regs, decls, helperDecls, ff: [], fnDecls, rayGenFn, src, rawOut: mapped, out: alphaLin(`color(from ${mapped} ${CLIP} r g b / none)`, CLIP) };
}

// --gamut-method: edge-seeker. CSS Color 4 §14.2.3-4, EdgeSeeker, without its table: the table holds, by hue, the cusp
// (the color of most chroma, sampled on HSL (h, 100%, 50%): the cube's hexagon of edges) and a curvature from the HSL
// (h, 100%, 75%) point; here both are found where they are. The cusp is adaptive()'s (cusp() above: its registers and
// knots). The curve point is on the 75% hexagon in linear light (a + (1 - a) times the hexagon, a = the 50% grey's
// linear value), the s whose OKLCH hue is the color's, two Newton steps from the cusp's s (from knots of its own, three

// s: 0.72/255 from the spec's, two: 0.19). Then the spec's curvature from the two points, the line from black to the cusp below it and the arc
// to white above it (the smaller of the two at any L), chroma min(c, that), clipped; in gamut, the color. Every number
// rides in channels (Firefox rounds alpha). To sRGB and Display P3 in linear light; to rec2020 and a98-rgb in their
// encoded channels, as adaptive() runs (the hexagons are the same edges there: each transfer keeps 0 and 1), the 75%
// point's grey --gamut--es-a, 0.5 encoded (the spec samples HSL in the destination's own RGB); in gamut tested in
// --gamut--fl (srgb-linear there, the target read by its matrix: WebKit 26.4 converts to rec2020 with negative
// channels as 0). Not to prophoto-rgb: §14.2.4 builds its table "for an RGB destination color space with


export const A75 = ((x) => ((x + 0.055) / 1.055) ** 2.4)(0.5);
// EdgeSeeker's hexagon power and 75% grey by target: a98-rgb uses p=0.5 (sqrt(), zero pow()) with a=0.25 so sqrt(0.25) = 0.5
// identically on the 75% hexagon (worst 0.46/255 across 1,255 cases, 0 over 1/255); rec2020 uses encoded channels (a=0.5).
// EdgeSeeker shares adaptive()'s cusp power (--gamut--ad-p) so both methods evaluate one shared 5-step Newton cusp.
const ES_P = 'var(--gamut--ad-p, 1)';
export const ES_ENC = { rec2020: { p: 1, a: 0.5 }, 'a98-rgb': { p: 0.5, a: 0.25 } };
export function edgeSeeker(LIN = 'var(--gamut--lin)', FL = `var(--gamut--fl, ${LIN})`, { dsVar = null, cl = 'clamp(0, r, 1) clamp(0, g, 1) clamp(0, b, 1)' } = {}) {
  const regs = [], decls = [];
  const R = (n, e) => { regs.push(n); decls.push(`${n}: ${e};`); };
  const U = (n, e) => { decls.push(`${n}: ${e};`); };
  cusp((x, e) => R(`--gamut--ad-${x}`, e), LIN, ES_P, '--gamut--ad-hx', dsVar, (x, e) => U(`--gamut--ad-${x}`, e));
  const { E, step } = hexagon('var(--gamut--ad-t)', `var(--gamut--es-a, ${n9(A75)})`, LIN, 0.001, ES_P, '--gamut--es-hx', dsVar);
  // One 75%-hexagon Newton step holds sRGB (0.20/255), Display P3 (0.36) and a98-rgb (0.46) within 1/255;
  // only rec2020 runs step 2 (s2Expr) via --gamut--es-sf (unregistered: read once by es-v).
  R('--gamut--es-s1', step('var(--gamut--ad-s2)', 0.75));
  const s2Expr = step('var(--gamut--es-s1)', 0.75);
  U('--gamut--es-v', `oklch(from ${E('var(--gamut--es-sf, var(--gamut--es-s1))', 0.75)} l c h / 1)`);
  // the curvature (spec: the circle through (0, 0), (x, y), (1, 1)), x = (1 - vL) / (1 - cL), y = vC / cC: their logs
  // halved by one OKLab mix (a and b), then the cusp's l and c beside k: --gamut--es-k is (cL, cC, k) as OKLab channels
  const K = 'color-mix(in oklab, oklab(from var(--gamut--ad-c) none calc(-1 * log(1 - l)) calc(-1 * log(hypot(a, b))) / 1), oklab(from var(--gamut--es-v) none calc(log(1 - l)) calc(log(hypot(a, b))) / none))';
  // the centre is on cx + cy = 1, so k = sqrt(2) v / sqrt(1 + v^2), v = (x - y) / (x^2 + y^2 - x - y): the spec's curvature
  // to 4e-12, and 0 when x = y as the spec says. Stage (exp(2a), exp(2b)) -> v -> k so exp() runs twice instead of 18 times.
  const expK = `oklab(from ${K} 0 calc(exp(2 * a)) calc(exp(2 * b)) / none)`;
  const vK = `oklab(from ${expK} 0 0 calc((a - b) / (a * a + b * b - a - b)) / none)`;
  R('--gamut--es-k', `color-mix(in oklab, oklab(from var(--gamut--ad-c) l calc(hypot(a, b)) none / 1), oklab(from ${vK} none none calc(1.41421356 * b / sqrt(1 + b * b)) / none))`);
  // the largest chroma at the color's L, cC min(L / cL, arc(x)), the arc at x = (1 - L) / (1 - cL) clamped to [0, 1]
  // (below the cusp, 1: the line wins), in stages of three numbers: (cL, L, k) -> (x, L / cL, k) -> arc and L / cL; with cC -> the chroma
  const Ain = 'color-mix(in oklab, oklab(from var(--gamut--es-k) l none b / 1), oklab(from var(--gamut--src) none l none / none))';
  // Stage t = sqrt(2 - k^2)/2 in inline alpha (strictly in [0.5, 0.707], exact float32 in all 3 engines) so arc uses 1 sqrt instead of 3
  const s1 = `oklab(from ${Ain} calc(progress(a, 1, l)) calc(a / l) b / calc(sqrt(2 - b * b) / 2))`;
  const s2 = `oklab(from ${s1} calc(l * (2 * alpha + b * (1 - l)) / 2) a calc(2 * alpha - b) / calc(0.5 + b / 4))`;
  const arc = `(4 * l / (b + sqrt(max(0, b * b + 8 * (4 * alpha - 2) * l))))`;
  const Bin = `color-mix(in oklab, oklab(from var(--gamut--es-k) a none none / 1), oklab(from ${s2} none calc(${arc}) a / none))`;
  U('--gamut--es-m', `oklab(from ${Bin} none calc(l * min(a, b)) none / 1)`);
  // chroma min(c, that) at the color's own l and h; in gamut (within 2e-5 in linear light), the input; both clipped
  const C = 'color-mix(in oklab, oklab(from var(--gamut--src) calc(hypot(a, b)) none none / 1), oklab(from var(--gamut--es-m) none a none / none))';
  const mapped = `color-mix(in oklch, oklch(from var(--gamut--src) l none h / 1), oklch(from oklab(from ${C} none calc(min(l, a)) 0 / none) none c none / none))`;
  U('--gamut--es-fit', `sign(max(0, ${DIST} + 0.00002))`);
  const flag = (a) => `color(from var(--gamut--src) ${FL} r g b / ${a})`;
  const out = `color-mix(in ${LIN}, color(from ${flag('var(--gamut--es-fit)')} ${LIN} ${cl} / alpha), color-mix(in ${LIN}, color(from ${mapped} ${LIN} ${cl} / none), color(from ${flag('calc(1 - var(--gamut--es-fit))')} ${LIN} none none none / alpha)))`;
  const src = '--gamut--src: oklch(from var(--gamut--in0) clamp(0, l, 1) calc(min(c, 4) * clamp(0, sign(l * (1 - l)), 1)) h / none);';
  return { regs, decls, ff: [], src, s2Expr, s2Decl: `--gamut--es-s2: ${s2Expr};`, rawOut: out, out: alphaLin(`color(from ${out} ${LIN} r g b / none)`) };
}
// The secant's matrix for .screen-edge to rec2020, a98-rgb and prophoto-rgb (mapper()): a target's
// linear channels from srgb-linear's, each row a calc() of r, g and b (Color.js 0.7.1's matrices, ProPhoto's through
// Bradford), 9 digits. With compact=true, uses exact white-point identity (sum_j m_{ij} = 1) to drop diagonal floats.
const SEC_WP = {
  rec2020: { r: 'calc(r + 0.32928 * (g - r) + 0.043313 * (b - r))', g: 'calc(g + 0.069097 * (r - g) + 0.011362 * (b - g))', b: 'calc(b + 0.016391 * (r - b) + 0.088013 * (g - b))' },
  'a98-rgb': { r: 'calc(r + 0.28487 * (g - r))', g: 'g', b: 'calc(b + 0.041162 * (g - b))' },
  'prophoto-rgb': { r: 'calc(r + 0.33015 * (g - r) + 0.14057 * (b - r))', g: 'calc(g + 0.098366 * (r - g) + 0.028163 * (b - g))', b: 'calc(b + 0.016875 * (r - b) + 0.11766 * (g - b))' },
};
export function secRows(target, { withDist = true, compact = false } = {}) {
  const v = compact && SEC_WP[target] ? SEC_WP[target] : secVals(target);
  return `${withDist ? `--gamut--dist: ${secVals(target).dist}; ` : ''}${['r', 'g', 'b'].map((x) => `--gamut--sec-${x}: ${v[x]};`).join(' ')}`;
}
// the same as values: { dist, r, g, b }
export function secVals(target, { compact = false } = {}) {
  if (compact && SEC_WP[target]) return { ...SEC_WP[target], dist: SEC_DIST, dist2: SEC_DIST2_PP };
  const cached = PRECOMPUTED_SEC[target];
  if (cached) return { ...cached };
  const C0 = createRequire(import.meta.url)('colorjs.io'), Color = C0.default ?? C0;
  const lin = { rec2020: 'rec2020-linear', 'a98-rgb': 'a98rgb-linear', 'prophoto-rgb': 'prophoto-linear' }[target];
  const rows = [0, 1, 2].map((i) => [[1, 0, 0], [0, 1, 0], [0, 0, 1]].map((e, j) => [+new Color('srgb-linear', e).to(lin).coords[i].toPrecision(9), 'rgb'[j]]).filter(([k]) => Math.abs(k) > 1e-12)
    .map(([k, ch], j) => `${j ? (k < 0 ? ' - ' : ' + ') : k < 0 ? '-' : ''}${k === 1 ? '' : `${Math.abs(k)} * `}${ch}`).join(''));
  // dist2: the same without red's floor, for .screen-edge's second search to prophoto-rgb (lastExit())
  return { dist: `calc(0.5 - max(${rows.map((e) => `abs(${e} - 0.5)`).join(', ')}))`,
    dist2: `calc(0.5 - max(${rows.map((e, i) => (i ? `abs(${e} - 0.5)` : `${e} - 0.5`)).join(', ')}))`,
    ...Object.fromEntries(rows.map((e, i) => ['rgb'[i], `calc(${e})`])) };
}
// Ray Trace's far point past the target cube's diameter in srgb-linear (rec2020 2.83, a98-rgb 2.33, prophoto-rgb 3.55)
export const RAY_FAR = 4;
// All capability guards share the unified CSS Color 4 + Values 4 GUARD from common.mjs.
export { GUARD };
