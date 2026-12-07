// Next-generation 0-frame 3D gamut mapping parts in gamutant.css:
//   .minde-3d       0-frame 3-step active-set Gauss-Newton on [0, 1]^3, weighted (modules/active-set-gma.mjs)
//   .ciede2000-fit  0-frame 4-step 3D Minimum-CIEDE2000 gamut mapper (modules/ciede2000-collapse.mjs)
import { compileCiede2000Collapse } from './ciede2000-collapse.mjs';
import { compileActiveSetGma } from './active-set-gma.mjs';
import { compileCpsChain, compileFamilyClass, compileHelperFunction, compilePartClass, compilePartFunction } from './part-ir.mjs';

export function minde3dPart() {
  const built = compileActiveSetGma({
    cls: '.minde-3d', prefix: '--gamut--m3-', sharedPrefix: '--gamut--as-', sharedCls: '.minde-3d, .ciede2000-fit', shareStepKernel: true,
    standalone: false, steps: 2, warmStart: true, barrierD: true, barrierS: false, barrierDx: false, unregLocals: true, weight: { prop: '--gamut-wl', initial: 1 },
  });
  return compileFamilyClass({
    registers: built.ir.regSteps.map((s) => ({ name: s.name, syntax: '<color>', initial: 'transparent' })),
    rules: [
      { selector: '.minde-3d, .ciede2000-fit', decls: built.ir.sharedHelperSteps },
      {
        selector: '.minde-3d',
        decls: [
          ...built.ir.ownHelperSteps,
          ...built.ir.allColorSteps,
          { name: '--gamut-out', expr: `color-mix(in srgb-linear, ${built.ir.outExpr} 100%, var(--gamut-in) 0%)` },
        ],
      },
    ],
  });
}

export function ciede2000FitPart() {
  const built = compileCiede2000Collapse({
    cls: '.ciede2000-fit', prefix: '--gamut--c2-', sharedPrefix: '--gamut--as-', emitShared: false, shareStepKernel: true,
    standalone: false, quadSteps: 1, steps: 1, relax: 0.95, dampK: 0.12, warmScale: 0.5, warmStart: false, barrierD: true, barrierF: true, barrierF0: true, barrierG0: false, barrierDx: false, barrierRm: false, unregLocals: true,
  });
  return compilePartClass({
    name: 'ciede2000-fit',
    registers: [
      ...built.ir.numSteps.map((s) => ({ name: s.name, syntax: '<number>', initial: '0' })),
      ...built.ir.regSteps.map((s) => ({ name: s.name, syntax: '<color>', initial: 'transparent' })),
    ],
    steps: [...built.ir.numSteps, ...built.ir.macroSteps, ...built.ir.stageSteps, ...built.ir.allColorSteps],
    outExpr: built.ir.outExpr,
  });
}

export function gmaDirectFunctions(pool) {
  // minde-3d: 2-step CPS chain (--gamut--m3-step + k1) from diagonal-GN warm-start x0
  const m3Built = compileActiveSetGma({
    cls: '.minde-3d', prefix: '--gamut--m3-', sharedPrefix: '--gamut--as-', sharedCls: '.minde-3d, .ciede2000-fit',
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

  // ciede2000-fit: 1-quad + 1-CIEDE2000 step sharing one active-set projection helper (--gamut--c2-as)
  const c2Built = compileCiede2000Collapse({
    cls: '.ciede2000-fit', prefix: '--gamut--c2-', sharedPrefix: '--gamut--as-', emitShared: true,
    standalone: false, quadSteps: 1, steps: 1, relax: 0.95, dampK: 0.12, warmScale: 0.5, warmStart: false, barrierD: false, barrierF: false, barrierF0: false, barrierG0: false, barrierDx: false, barrierRm: false, unregLocals: true,
  });
  const c2ByName = new Map(c2Built.ir.allColorSteps.map((s) => [s.name, s]));
  const c2AsFn = compileHelperFunction({
    fnName: '--gamut--c2-as',
    args: ['--gamut--c2-x0', '--gamut--c2-s0', '--gamut--c2-d0'],
    steps: [c2ByName.get('--gamut--c2-dx0')],
    result: c2ByName.get('--gamut--c2-x1').expr,
    returnType: '<color>',
  });
  const ciede2000Fn = compilePartFunction({
    name: 'ciede2000-fit',
    args: ['--gamut-c2k-l', '--gamut-c2k-c', '--gamut-c2k-h'],
    registers: [
      ...c2Built.ir.numSteps.map((s) => ({ name: s.name, syntax: '<number>', initial: '0' })),
      { name: '--gamut--c2-f0', syntax: '<color>', initial: 'transparent' },
      { name: '--gamut--c2-x1', syntax: '<color>', initial: 'transparent' },
      { name: '--gamut--c2-f1', syntax: '<color>', initial: 'transparent' },
      { name: '--gamut--c2-d1', syntax: '<color>', initial: 'transparent' },
    ],
    steps: [
      ...c2Built.ir.numSteps, ...c2Built.ir.macroSteps, ...c2Built.ir.stageSteps,
      c2ByName.get('--gamut--c2-x0'),
      c2ByName.get('--gamut--c2-f0'),
      c2ByName.get('--gamut--c2-d0'),
      c2ByName.get('--gamut--c2-s0'),
      { name: '--gamut--c2-x1', expr: '--gamut--c2-as(var(--gamut--c2-x0), var(--gamut--c2-s0), var(--gamut--c2-d0))' },
      c2ByName.get('--gamut--c2-f1'),
      c2ByName.get('--gamut--c2-d1'),
      c2ByName.get('--gamut--c2-s1'),
    ],
    outExpr: '--gamut--c2-as(var(--gamut--c2-x1), var(--gamut--c2-s1), var(--gamut--c2-d1))',
  }, pool);

  return {
    helpersBefore: {
      'minde-3d': m3.fns,
      'ciede2000-fit': [c2AsFn],
    },
    byPart: new Map([
      ['minde-3d', minde3dFn],
      ['ciede2000-fit', ciede2000Fn],
    ]),
  };
}
