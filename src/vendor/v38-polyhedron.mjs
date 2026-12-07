// Shared factored multi-apex convex polyhedron engine for gamutant.css and csspp.
// Turns any 3D star-shaped color boundary in opponent space (l, a, b) into a single
// zero-hypot(), zero-sqrt(), zero-trig CSS scale factor:
//   1 / max(1, max(u_i*a + v_i*b) / max(eps, den_g(l)), ...)
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 noscript.ing contributors

const fmtNum = (x, prec = 4) => {
  const s = String(+x.toPrecision(prec)).replace(/^(-?)0\./, '$1.');
  return s === '-0' ? '0' : s;
};

const fmtDot = ([u, v], div = 1, prec = 4) => {
  const su = u / div, sv = v / div;
  const ta = Math.abs(su) > 1e-12 ? `${fmtNum(su, prec)}*a` : '';
  const tb = Math.abs(sv) > 1e-12
    ? (ta ? (sv < 0 ? ` - ${fmtNum(-sv, prec)}*b` : ` + ${fmtNum(sv, prec)}*b`) : `${fmtNum(sv, prec)}*b`)
    : '';
  return `${ta}${tb}` || '0';
};

const fmtGroup = (vs, den, { div = 1, floor = '.02', prec = 4 } = {}) => {
  if (!vs || !vs.length) return null;
  const body = vs.length > 1 ? `max(${vs.map((p) => fmtDot(p, div, prec)).join(',')})` : `(${fmtDot(vs[0], div, prec)})`;
  return den === '1' ? body : `${body}/max(${floor},${den})`;
};

// Format a grouped polyhedron { [apexKey]: [[u, v], ...] } as a CSS scale expression.
// clampTo1=true returns min(1, cap/C) = 1 / max(1, ...); clampTo1=false returns cap/C = 1 / max(1e-9, ...) (for unit (cos h, sin h) rays).
function formatPolyhedronCss(cones, apexDefs, { div = 1, floor = '.02', clampTo1 = true, prec = 4 } = {}) {
  const parts = [];
  for (const { key, den, floor: aFloor } of apexDefs) {
    const g = fmtGroup(cones[key], den, { div, floor: aFloor ?? floor, prec });
    if (g) parts.push(g);
  }
  return `1/max(${clampTo1 ? '1' : '1e-9'},${parts.join(',')})`;
}

// Greedy build-time optimizer for factored multi-apex convex outer polyhedra:
// given shell points [{ L, a, b }] and apex definitions [{ key, den, fn }],
// finds up to maxPlanes supporting half-spaces with zero leak (cap >= margin * C_shell everywhere)
// maximizing min(C_shell / cap).
function fitFactoredPolyhedron(pts, apexDefs, { maxPlanes = 10, margin = 1.02, angles = 180 } = {}) {
  const cands = [];
  for (let gi = 0; gi < apexDefs.length; gi++) {
    const denFn = apexDefs[gi].fn;
    for (let ai = 0; ai < angles; ai++) {
      const th = (ai / angles) * 2 * Math.PI, ux = Math.cos(th), uy = Math.sin(th);
      let maxR = 0;
      for (let i = 0; i < pts.length; i++) {
        const d = ux * pts[i].a + uy * pts[i].b;
        if (d > 0) {
          const r = d / denFn(pts[i].L);
          if (r > maxR) maxR = r;
        }
      }
      if (maxR > 1e-9) {
        const sc = 1 / (margin * maxR), u = ux * sc, v = uy * sc;
        const ratios = new Float32Array(pts.length);
        for (let i = 0; i < pts.length; i++) ratios[i] = Math.max(0, (u * pts[i].a + v * pts[i].b) / denFn(pts[i].L));
        cands.push({ gi, u, v, ratios });
      }
    }
  }
  const bestR = new Float32Array(pts.length), picked = [];
  for (let step = 0; step < maxPlanes; step++) {
    const idx = Array.from({ length: pts.length }, (_, i) => i)
      .sort((a, b) => bestR[a] - bestR[b])
      .slice(0, Math.min(200, pts.length));
    let bc = null, bs = -1;
    for (const c of cands) {
      let minR = Infinity, sumL = 0;
      for (let k = 0; k < idx.length; k++) {
        const i = idx[k], r = Math.max(bestR[i], c.ratios[i]);
        if (r < minR) minR = r;
        sumL += r;
      }
      const s = minR * 10 + sumL / idx.length;
      if (s > bs) { bs = s; bc = c; }
    }
    if (!bc) break;
    picked.push(bc);
    for (let i = 0; i < pts.length; i++) if (bc.ratios[i] > bestR[i]) bestR[i] = bc.ratios[i];
  }
  const cones = Object.fromEntries(apexDefs.map((a) => [a.key, []]));
  for (const p of picked) cones[apexDefs[p.gi].key].push([+p.u.toPrecision(4), +p.v.toPrecision(4)]);
  let minRatio = Infinity, maxRatio = 0;
  for (let i = 0; i < pts.length; i++) {
    if (bestR[i] < minRatio) minRatio = bestR[i];
    if (bestR[i] > maxRatio) maxRatio = bestR[i];
  }
  return { cones, minRatio, maxRatio };
}

// 1. Factored 4-apex tent/cone convex outer polyhedron of the deltaEOK = 0.02 shell in OKLab (l, a, b)
//    per monotone RGB target (9-10 planes, 304-320 B, 0.00000 leak: max C_jnd/cap <= 0.977,
//    min C_jnd/cap >= 0.635 across sRGB, Display P3, Rec. 2020 and a98-rgb).
export const CAP_APEX = [
  { key: 'lo1', den: 'l + .055', floor: '.02' },
  { key: 'lo2', den: 'l + .15', floor: '.02' },
  { key: 'hi0', den: '1.018 - l', floor: '.02' },
  { key: 't1', den: 'min(l + .03, 1.03 - l)', floor: '.02' },
  { key: 't2', den: 'min(l + .03, 1.5*(1.02 - l))', floor: '.02' },
  { key: 't3', den: 'min(1.5*(l + .02), 1.03 - l)', floor: '.02' },
];
export const CAP_CONES = {
  srgb: {
    lo1: [[2.153, -0.5768], [-2.103, 1.419], [1.705, 1.829], [-0.09581, 2.744], [-2.36, -1.002]],
    lo2: [[0.08749, 5.012], [-4.68, -1.08]],
    t1: [[0.024, -1.375], [1.221, 0.5184]],
    t2: [[-0.8533, -0.08969]],
  },
  'display-p3': {
    lo1: [[1.539, -1.118], [2.12, 0.5285], [-2.511, -0.7199], [0.1907, 2.728], [-1.244, 2.154]],
    lo2: [[-3.783, -1.229]],
    t1: [[1.041, 0.5077], [-0.08976, -1.284]],
    t2: [[1.078, 0], [-0.7457, -0.05215]],
  },
  rec2020: {
    lo1: [[-2.068, -0.2539], [1.389, -0.9729], [-0.6867, 2.395], [1.829, 0.4561], [0.2368, 2.706]],
    hi0: [[-0.3977, -0.02781]],
    t2: [[0.9985, 0.4238], [0.2407, -1.238]],
    t3: [[-0.1096, -1.253]],
  },
  'a98-rgb': {
    lo1: [[2.127, -0.61], [-2.255, 0.07873], [-2.262, -1.153], [0.2412, 2.757], [2.399, 0.5099]],
    lo2: [[0.166, 4.753]],
    t1: [[0.9159, 0.487], [-0.06894, -1.315]],
    t2: [[0.9839, -0.01717], [-0.8106, -0.07092]],
  },
};
export const CAP_SC = {
  ...Object.fromEntries(
    Object.entries(CAP_CONES).map(([g, cones]) => [g, formatPolyhedronCss(cones, CAP_APEX, { div: 1.02, floor: '.02', clampTo1: true, prec: 3 })])
  ),
  'prophoto-rgb': 'min(1,4/hypot(a,b))',
};
