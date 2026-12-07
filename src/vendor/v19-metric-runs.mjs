// Each hidden glyph run contributes one intrinsic width. The absolutely
// positioned reader measures that width without adding its contents to it.
export function metricRuns(stem, runs, fontSize) {
  const cls = (suffix) => `${stem}-${suffix}`;
  const regs = runs.map(({ property }) => `@property ${property} { syntax: '<number>'; inherits: true; initial-value: 0; }`);
  const stages = runs.flatMap(({ name, text, property, offset }, i) => {
    const stage = `.${cls(name)}`;
    const next = cls(runs[i + 1]?.name ?? 'out');
    return [
      `${stage} { display: block; position: relative; width: max-content; }`,
      `${stage}::before { content: "${text}"; display: block; white-space: pre; visibility: hidden; }`,
      `${stage} > .${cls('cq')} > .${next} { ${property}: calc(100cqw / ${fontSize / 1000}px - ${offset}); }`,
    ];
  });
  const css = [...regs, `.${cls('cq')} { position: absolute; inset: 0; container-type: inline-size; }`, ...stages].join('\n');
  function markup(inner = '', prefix = '') {
    return runs.reduceRight((body, { name }) =>
      `<div class="${prefix}${cls(name)}"><div class="${prefix}${cls('cq')}">${body}</div></div>`,
    `<div class="${prefix}${cls('out')}">${inner}</div>`);
  }
  return { css, markup };
}
