// At fixed hue, linear RGB / L³ is cubic in C/L. Local series for the
// outer roots of the limiting faces, from edge-cubic-series.mjs. Terms
// near a double root use sqrt(h - h0). The green ProPhoto face is
// inactive below its fold. Verify the fitted point in the target cube.
const faces = [
  [
    // srgb
    'l*(.692325 + (h - 264.14)*(-.0068806006 + (h - 264.14)*(.00010590819)))',
    '.30777758 + (h - 264.14)*(-.00022777007) + (l - 0.46)*(-.67674879 + (h - 264.14)*(.00096763826) + (l - 0.46)*(.17558921))',
  ],
  [
    // rec2020
    'l*(.90285953 + (h - 245.16)*(-.012546073 + (h - 245.16)*(.00024681369)))',
    '.37759198 + (h - 245.16)*(-.002542172) + (l - 0.43)*(-.7587578 + (h - 245.16)*(.0066662738) + (l - 0.43)*(.13220113))',
  ],
  [
    // prophoto
    'l*(3.6977639 + sqrt(max(0,h - 192.5578763))*(.86763514 + sqrt(max(0,h - 192.5578763))*(.055416143 + sqrt(max(0,h - 192.5578763))*(.051058772 + sqrt(max(0,h - 192.5578763))*(-.013279685 + sqrt(max(0,h - 192.5578763))*(.0058357595))))))',
    '(l*(6.3496981 + sqrt(max(0,h - 197.6047294))*(-2.1855717 + sqrt(max(0,h - 197.6047294))*(.56574795 + sqrt(max(0,h - 197.6047294))*(-.16125475 + sqrt(max(0,h - 197.6047294))*(.039397109 + sqrt(max(0,h - 197.6047294))*(-.0060438916 + sqrt(max(0,h - 197.6047294))*(.00041875067)))))))) + 2*max(0,sign(197.6047294 - h))',
    '.98735822 + (h - 199.5)*(-.04038402 + (h - 199.5)*(.0018004077 + (h - 199.5)*(-.00007759343 + (h - 199.5)*(.0000037652596 + (h - 199.5)*(-1.6847287e-7))))) + (l - 0.39)*(-1.8188955 + (h - 199.5)*(.071872863 + (h - 199.5)*(-.0030572313 + (h - 199.5)*(.00012701804 + (h - 199.5)*(-.0000044680145)))) + (l - 0.39)*(.15749988 + (h - 199.5)*(.00423062 + (h - 199.5)*(-.0012457753 + (h - 199.5)*(.00012984821))) + (l - 0.39)*(.38198404 + (h - 199.5)*(-.025420551 + (h - 199.5)*(.00062088235)) + (l - 0.39)*(-.05061786 + (h - 199.5)*(-.013844756)))))',
  ],
  [
    // prophoto
    '.21387305 + (h - 101.5)*(.027298627 + (h - 101.5)*(.0017813757 + (h - 101.5)*(.000044223614 + (h - 101.5)*(.0000018229468)))) + (l - 0.991)*(-8.5208142 + (h - 101.5)*(.098965308 + (h - 101.5)*(.03295186 + (h - 101.5)*(-.0026699746))) + (l - 0.991)*(-196.57999 + (h - 101.5)*(18.182312 + (h - 101.5)*(.15014743)) + (l - 0.991)*(-9510.6008 + (h - 101.5)*(298.62907) + (l - 0.991)*(-740221.39))))',
    'l*(.26640103 + (h - 104.5)*(.0015431739 + (h - 104.5)*(.000049052886 + (h - 104.5)*(4.3564595e-7))))',
  ],
];

// Carry accepted C/1.5 in L. A zero requests the ordinary first exit.
// Use the original input for closely spaced roots. Storing its hue
// before comparing it merges distinct sides of the blue cusp.
export function edgeFaces(input, target, threshold) {
  const src = `oklch(from ${input} max(.15,l) 0 min(1e9,h)/none)`;
  const windows = [
    [threshold, 264.35, '.47 - l', '.00004'],
    [245.06676, 245.47, '.45 - l', '.00001'],
    [192.55788, 206.13, '.57 - l', '.00014'],
    [99, 107, 'l - .98', '.00003'],
  ];
  const choices = faces.map((row, i) => {
    const [lo, hi, bound, pad] = windows[i];
    const value =
      i === 2 ? `min(${row[0]} - ${pad},${row[1]} - .00003,${row[2]} - ${pad})` : `min(${row.join(',')}) - ${pad}`;
    return `(${value})*max(0,sign(min(h - ${lo},${hi} - h,${bound})))`;
  });
  const point = (expr) => `oklch(from ${src} l max(0,${expr}) h/1)`;
  // Safari clamps some negative channels to zero. The slack for the blue
  // cusp would then admit a ProPhoto candidate into other target gamuts.
  // Pack the blue flag in the upper half of alpha, the chroma in the rest.
  const test = (p, eager = false) => {
    const encode = eager ? 'var(--gamut--se-pack,c/1.5)' : 'c/1.5';
    const inside = 'alpha*max(0,sign(min(r + .0001,g,b,1 - max(r,g,b)) - 1e-6))';
    const accept = eager ? `var(--gamut--se-accept,${inside})` : inside;
    return `oklch(from color(from oklch(from ${p} l c h/calc(${encode})) var(${target}) 0 0 0/calc(${accept})) alpha none none/1)`;
  };
  const lazy = test(
    `if(style(${target}:srgb):${point(choices[0])};style(${target}:rec2020):${point(choices[1])};style(${target}:prophoto-rgb):${point(choices.slice(2).join(','))};else:oklch(0 0 0))`,
  );
  // Below L=.42 the blue windows exit through G=0. The homogeneous
  // solution is linear in L, with one short slope in hue for each gamut.
  const direct = [
    [264.14, 0.692325, -0.0068806],
    [245.16, 0.90286, -0.012546],
  ].map(([h, s, m], i) => {
    const [lo, hi] = windows[i];
    return `oklch(from ${src} calc(l*(${s} + (h - ${h})*(${m}))*max(0,sign(min(h - ${lo},${hi} - h)))/1.5) none none/1)`;
  });
  const flag = (origin) =>
    `oklch(from ${origin} calc((1 - .25*max(0,sign(.42 - l)))*max(0,sign(max(.21 - abs(h - 264.14),.31 - abs(h - 245.16)))) + .5*max(0,sign(max(7.25 - abs(h - 199.5),min(l - .95,4 - abs(h - 103)))))) calc(max(0,sign(l - .94))*.5 + .5) 0/1)`;
  const dispatch = (tag, fallback) => {
    const is = (l, c = '.5') => `style(${tag}:oklch(${l} ${c} 0))`;
    const ordinary = `${is(0)} or ${is(0, 1)} or ((${is('.5')} or ${is('.5', 1)}) and (not style(${target}:prophoto-rgb)))`;
    return `if(${ordinary}:oklch(0 none none);${is('.75')} and style(${target}:srgb):${direct[0]};${is('.75')} and style(${target}:rec2020):${direct[1]};else:${fallback})`;
  };
  // Function arguments don't have the class's registered style queries
  // in WebKit. Pack the short low-light root in C and the checked fit in
  // L. If C is present it is the same root the class takes directly.
  const short = direct.map((s) =>
    s.replace('calc(l*', 'none calc(l*').replace('min(h -', 'min(.42 - l,h -').replace(' none none/1)', ' none/1)'),
  );
  const low = `if(style(${target}:srgb):${short[0]};style(${target}:rec2020):${short[1]};else:oklch(none 0 none))`;
  const fn = `oklch(from color-mix(in oklch,${lazy},${low}) calc(l*(1 - sign(c)) + c) none none/1)`;
  return { fn, lazy, eager: test(point(choices.join(',')), true), flag, dispatch };
}
