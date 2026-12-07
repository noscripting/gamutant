// Next-generation 0-frame multi-gamut 3D gamut mapping parts in gamutant.css:
//   .minde-3d       0-frame active-set Gauss-Newton in OkLab (srgb, display-p3, rec2020)
//   .ciede2000-fit  0-frame direct-<color> 3D Minimum-CIEDE2000 mapper (srgb, display-p3, rec2020)
//   .cam16-fit      0-frame direct-<color> 3D Minimum-CAM16-UCS (J'a'b') mapper (srgb, display-p3, rec2020)
import { compileActiveSetGma } from './active-set-gma.mjs';
import { buildCam16UcsSpec, buildDirectC2KSpec } from './direct-3d-gma.mjs';
import { compileCpsChain, compileFamilyClass, compilePartClass, compilePartFunction, selectIf } from './part-ir.mjs';

export function minde3dPart() {
  const opts = {
    cls: '.minde-3d', prefix: '--gamut--m3-', sharedPrefix: '--gamut--as-', sharedCls: '.minde-3d', shareStepKernel: false,
    standalone: false, steps: 2, warmStart: true, barrierD: true, barrierS: false, barrierDx: false, unregLocals: true, weight: { prop: '--gamut-wl', initial: 1 },
  };
  const srgb = compileActiveSetGma({ ...opts, dest: 'srgb' });
  const wlMix = (expr) => `color-mix(in srgb-linear, ${expr} calc(100% + 0% * var(--gamut-wl, 1)), var(--gamut-in) 0%)`;
  const baseByName = new Map([...srgb.ir.ownHelperSteps, ...srgb.ir.allColorSteps].map((s) => [s.name, s.expr]));
  const targetBlocks = ['display-p3', 'rec2020'].map((dest) => {
    const t = compileActiveSetGma({ ...opts, dest });
    const diff = [...t.ir.ownHelperSteps, ...t.ir.allColorSteps]
      .filter((s) => baseByName.get(s.name) !== s.expr);
    return {
      at: `@container style(--gamut-target: ${dest})`,
      rules: [{
        selector: '.minde-3d',
        decls: [
          ...diff,
          { name: '--gamut-out', expr: wlMix(t.ir.outExpr) },
        ],
      }],
    };
  });
  return compileFamilyClass({
    registers: srgb.ir.regSteps.map((s) => ({ name: s.name, syntax: '<color>', initial: 'transparent' })),
    rules: [{
      selector: '.minde-3d',
      decls: [
        ...srgb.ir.sharedHelperSteps,
        ...srgb.ir.ownHelperSteps,
        ...srgb.ir.allColorSteps,
        { name: '--gamut-out', expr: wlMix(srgb.ir.outExpr) },
      ],
    }],
    blocks: targetBlocks,
  });
}

export function ciede2000FitPart() {
  const built = buildDirectC2KSpec({ prefix: '--gamut--c2-', steps: 4, relax: 0.75 });
  return compilePartClass({
    name: 'ciede2000-fit',
    registers: built.registers,
    steps: built.steps,
    outExpr: built.outExpr,
    containers: built.targetContainers,
  });
}

export function cam16FitPart() {
  const built = buildCam16UcsSpec({ prefix: '--gamut--uc-', steps: 4 });
  return compilePartClass({
    name: 'cam16-fit',
    registers: built.registers,
    steps: built.steps,
    outExpr: built.outExpr,
    containers: built.targetContainers,
  });
}

export function gmaDirectFunctions(pool) {
  // minde-3d: 2-step CPS chain (--gamut--m3-step + k1) from diagonal-GN warm-start x0
  const m3Built = compileActiveSetGma({
    cls: '.minde-3d', prefix: '--gamut--m3-', sharedPrefix: '--gamut--as-', sharedCls: '.minde-3d',
    standalone: false, steps: 2, warmStart: true, barrierD: false, barrierS: false, barrierDx: false, unregLocals: true, weight: { prop: '--gamut-wl', initial: 1 },
  });
  const m3ByName = new Map(m3Built.ir.allColorSteps.map((s) => [s.name, s]));
  const m3 = compileCpsChain({
    prefix: '--gamut--m3-',
    input: '--gamut--m3-x0',
    stepRegisters: [],
    stepSteps: [m3ByName.get('--gamut--m3-d0'), m3ByName.get('--gamut--m3-s0'), m3ByName.get('--gamut--m3-dx0')],
    stepResult: m3ByName.get('--gamut--m3-x1').expr,
    steps: 2,
    wrapLast: (e) => `color(from ${e} srgb-linear r g b / 1)`,
  });
  const minde3dFn = compilePartFunction({
    name: 'minde-3d',
    fallback: 'in',
    args: ['--gamut-in', '--gamut-wl none'],
    registers: ['t', 'x0'].map((k) => ({ name: `--gamut--m3-${k}`, syntax: '<color>', initial: 'transparent' })),
    steps: [...m3Built.ir.helperSteps, ...['t', 'xc', 'snw', 'dw', 'x0'].map((k) => m3ByName.get(`--gamut--m3-${k}`))],
    outExpr: `color-mix(in srgb-linear, ${m3.call} 100%, var(--gamut-in) 0%)`,
  }, pool);

  // ciede2000-fit: direct-<color> 4-step lab() active-set solver (accepts l, c, h or --gamut-in via fallback)
  const c2Spec = buildDirectC2KSpec({ prefix: '--gamut--c2-', steps: 4, relax: 0.75, targets: [] });
  const ciede2000Fn = compilePartFunction({
    name: 'ciede2000-fit',
    args: ['--gamut-c2k-l', '--gamut-c2k-c', '--gamut-c2k-h'],
    registers: c2Spec.registers,
    steps: [{ name: '--gamut-in', expr: 'initial' }, ...c2Spec.steps],
    outExpr: c2Spec.outExpr,
  }, pool);

  // cam16-fit: direct-<color> 4-step CAM16-UCS (J'a'b') active-set solver (supports --gamut-target: srgb, display-p3, rec2020)
  const ucSpec = buildCam16UcsSpec({ prefix: '--gamut--uc-', steps: 4 });
  const ucTargetMap = new Map();
  for (const c of ucSpec.targetContainers) {
    const m = /style\(--gamut-target:\s*([\w-]+)\)/.exec(c.cond);
    if (m) for (const s of c.steps) {
      if (!ucTargetMap.has(s.name)) ucTargetMap.set(s.name, []);
      ucTargetMap.get(s.name).push([m[1], s.expr]);
    }
  }
  const ucFnSteps = ucSpec.steps.map((s) => (
    ucTargetMap.has(s.name)
      ? { name: s.name, expr: selectIf('--gamut-target', [['srgb', s.expr], ...ucTargetMap.get(s.name)], 'srgb') }
      : s
  ));
  const cam16Fn = compilePartFunction({
    name: 'cam16-fit',
    fallback: 'in',
    args: ['--gamut-in'],
    registers: ucSpec.registers,
    steps: ucFnSteps,
    outExpr: ucSpec.outExpr,
  }, pool);

  return {
    helpersBefore: {
      'minde-3d': m3.fns,
    },
    byPart: new Map([
      ['minde-3d', minde3dFn],
      ['ciede2000-fit', ciede2000Fn],
      ['cam16-fit', cam16Fn],
    ]),
  };
}
