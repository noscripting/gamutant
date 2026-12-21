// Shared face geometry for the three constrained color projections.
// SPDX-License-Identifier: MIT
const RGB = ['r', 'g', 'b'];
const empty = [null, null, null];

export function rgbFace(d, tgt) {
  const clipTgt = (c) => d.rel(c, tgt, [d.clamp(0, 'r', 1), d.clamp(0, 'g', 1), d.clamp(0, 'b', 1)], 1);
  const rgb = (c, ch, a = 1) => d.rel(c, tgt, ch, a);
  const encoded = input => d.pin(rgb(input, RGB), { name: 'e0', reason: 'encoded-input' });

  // Test the two expressions derived from the original input. WebKit
  // misses equality if the clip reads back the rounded register.
  const guard = (first, input, solution, shared) => {
    d.meta.projection = { first, input: clipTgt(input), solution, shared };
  };

  // Red, green and blue faces carry .25, .5 and .75 in alpha. CAM16
  // also needs the signed mask to keep the selected coordinate fixed.
  const assign = (scores, start, pin) => {
    const code = d.add(0.5, d.mul(0.25, d.sub(d.pos(d.sub('b', d.max('r', 'g'))), d.pos(d.sub('r', d.max('g', 'b'))))));
    return pin(d.mix(tgt, start, rgb(scores, empty, code)), 'seed', true);
  };
  return { clipTgt, encoded, guard, assign };
}

export function axes(d) {
  const red = d.max(0, d.sub(2, d.mul(4, 'alpha'))), blue = d.max(0, d.sub(d.mul(4, 'alpha'), 2));
  const fr = d.sub(1, red), fb = d.sub(1, blue);
  const columns = (h, col) => [
    col([d.add('r', d.mul(h, fr)), d.add('g', d.mul(h, red)), 'b'], 0),
    col(['r', d.add('g', d.mul(h, blue)), d.add('b', d.mul(h, fb))], 1),
  ];
  return { red, blue, fr, fb, columns };
}

// A and B are half differences. Store the Gram cross term and both
// differences of squared norms in the unbounded opponent channels.
// Subtract before registering so rounded lightness never gets scaled up.
export function normalEquations(d, { lab, mix, on, pin, A, B, w, sq, scale, residualScale, divisor, n, coupled = true }) {
  const weighted = scale === 1 ? sq : d.mul(scale, sq);
  const norms = (x, y, z, first) => mix(lab(x, on(0, first)),
    mix(lab(y, on(1, weighted)), lab(z, on(2, weighted))));
  const g01 = d.sub(d.mul(2, 'b'), d.mul(0.5, d.add('l', 'a')));
  const detRatio = coupled ? d.max(1e-4, d.sub(1, d.div(d.pow(g01, 2), d.max(1e-18, d.mul('l', 'a'))))) : 1;
  const gram = pin(lab(norms(A, B, mix(A, B), weighted),
    ['l', 'a', g01], detRatio), 'gram' + n, false);
  const common = d.mul(divisor ?? scale / residualScale, 'l');
  const rhs = pin(lab(norms(w, mix(A, w), mix(B, w), divisor ? d.div(weighted, divisor) : d.mul(residualScale, sq)),
    [null, d.sub(d.mul(4, 'a'), common), d.sub(d.mul(4, 'b'), common)]), 'rhs' + n, false);
  return { gram, rhs };
}

// The displaced OKLab samples and the CIEDE2000 residuals carry
// different factors of two. Pass the step in those units explicitly.
export function faceRows(d, { lab, rgb, mix, on, pin, gram, rhs, point, red, blue, half, step, n, inline = false, coupled = true }) {
  const build = (c, i) => {
    const pair = mix(lab(gram, [i ? 'a' : 'l', null, 'b'], coupled ? 'alpha' : null), lab(rhs, on(1, c), null));
    const k = i ? 'b' : 'r', x = d.add(k, d.mul(i ? blue : red, d.sub('g', k)));
    const pos = rgb(point, empty, d.add(0.5 * half, d.mul(0.5, x)));
    const denom = d.max(1e-9, 'l');
    const ab = lab(pair, [coupled ? 'alpha' : null,
      d.div(d.mul(step, d.sub('a', 'l')), denom), d.div(d.neg('b'), denom)], null);
    return mix(ab, lab(pos, empty, 'alpha'));
  };
  return ['a', 'b'].map((c, i) => (inline ? () => build(c, i) : pin(build(c, i), 'row' + n + i, true)));
}

// Solve u = a + b*v and the reciprocal row, clamp the partner, then
// recover this coordinate in (x + half)². Only the first CIEDE2000
// pass uses an independent initial estimate of the partner.
export function faceMoves(d, { lab, mix, rgb, on, rows, h, half, coupled = true, encScale, bias = 50, centered = false }) {
  const bound = x => d.clamp(0, x, 1);
  const put = (c, z) => lab(c, on(0, z), null);
  const get = r => (typeof r === 'function' ? r() : r);
  const ok = encScale !== undefined;
  const inv = ok ? Math.round(1 / encScale) : 1;
  return rows.map((rowRef, i) => {
    const row = get(rowRef);
    let pair = get(rows[1 - i]), u = 'a';
    if (coupled) {
      const det = d.max(1e-4, 'l');
      const r1s = lab(pair, [null, d.div('a', det), d.div('b', det)], 'alpha');
      const a0l = put(row, ok ? d.add(0.5, d.mul(encScale, 'a')) : d.add(bias, 'a'));
      const value = ok ? d.sub(d.mul(inv, 'l'), inv / 2) : d.sub('l', bias);
      pair = mix(r1s, a0l);
      u = d.add('a', d.mul('b', value));
    }
    const x = d.sub(d.mul(2, 'alpha'), half);
    const clipped = bound(d.add(x, u));
    const other = put(pair, ok
      ? d.add(0.5 + 0.5 * half, d.sub(d.mul(0.5, clipped), 'alpha'))
      : d.add(d.num(bias + half, 7), d.sub(clipped, d.mul(2, 'alpha'))));
    const rowClean = coupled ? lab(row, [null, 'a', 'b'], 'alpha') : row;
    const step = d.add('a', d.mul('b', ok ? d.sub(d.mul(2, 'l'), 1) : d.sub('l', bias)));
    const next = d.sqrt(d.max(0, d.add(d.mul('alpha', 'alpha'), d.mul(d.add('alpha', 0.25 * h), step))));
    const delta = lab(mix(rowClean, other), empty, d.add(0.5, d.sub(next, 'alpha')));
    return centered
      ? rgb(delta, on(2 * i, d.sub(d.mul(2, 'alpha'), 1)), null)
      : rgb(delta, on(2 * i, 'alpha'));
  });
}
