// Next-generation 0-frame multi-gamut 3D gamut mapping parts in gamutant.css
// (5 targets: srgb, display-p3, rec2020, a98-rgb, prophoto-rgb):
//   .minde-3d       0-frame active-set Gauss-Newton in OkLab (shared IN/OUT/di target matrices)
//   .ciede2000-fit  0-frame direct-<color> 3D Minimum-CIEDE2000 mapper (shares --gamut--as-* & target blocks with .minde-3d)
//   .cam16-fit      0-frame direct-<color> 3D Minimum-CAM16-UCS (J'a'b') mapper (shares --gamut--gt-* & --gamut--mt-ad with .hct)
import { compileActiveSetGma, gamutTransformDecls } from './active-set-gma.mjs';
import { ALL_GMA_TARGETS, buildCam16UcsSpec, buildDirectC2KSpec, gamutTransformTemplates } from './direct-3d-gma.mjs';
import { compileCpsChain, compileFamilyClass, compilePartClass, compilePartFunction, selectIf } from './part-ir.mjs';

const SHARED_AS_WITH_C2K = new Set([
  'ac', 'af0', 'af1', 'af2', 'ld', 'eh', 'la', 'cr', 'of', 'oe', 'dk', 'j', 'fx',
  'i00', 'i01', 'i02', 'i10', 'i11', 'i12', 'i20', 'i21', 'i22',
  'o00', 'o01', 'o02', 'o10', 'o11', 'o12', 'o20', 'o21', 'o22',
  'di', 'dt', 'in', 'ot', 'ott', 'x0t',
]);

function applyTargetSelect(steps, targetContainers) {
  const byProp = new Map();
  for (const c of targetContainers) {
    const m = /style\(--gamut-target:\s*([\w-]+)\)/.exec(c.cond);
    if (!m) continue;
    for (const s of c.steps) {
      if (!byProp.has(s.name)) byProp.set(s.name, []);
      byProp.get(s.name).push([m[1], s.expr]);
    }
  }
  return steps.map((s) => (
    byProp.has(s.name)
      ? { name: s.name, expr: selectIf('--gamut-target', [['srgb', s.expr], ...byProp.get(s.name)], 'srgb') }
      : s
  ));
}

export function minde3dPart({ shareWithC2K = true } = {}) {
  const opts = {
    cls: '.minde-3d', prefix: '--gamut--m3-', sharedPrefix: '--gamut--as-', sharedCls: '.minde-3d', shareStepKernel: false,
    standalone: false, steps: 2, warmStart: true, barrierD: true, barrierS: false, barrierDx: false, unregLocals: true,
    paramTarget: true, weight: { prop: '--gamut-wl', initial: 1 },
  };
  const srgb = compileActiveSetGma({ ...opts, dest: 'srgb' });
  const wlMix = (expr) => `color-mix(in srgb-linear, ${expr} calc(100% + 0% * var(--gamut-wl, 1)), var(--gamut-in) 0%)`;
  const targetSel = shareWithC2K ? '.minde-3d, .ciede2000-fit' : '.minde-3d';
  const targetBlocks = ALL_GMA_TARGETS.map((dest) => ({
    at: `@container style(--gamut-target: ${dest})`,
    rules: [{ selector: targetSel, decls: gamutTransformDecls(dest, '--gamut--as-') }],
  }));
  const sharedForBoth = shareWithC2K
    ? srgb.ir.sharedHelperSteps.filter((s) => SHARED_AS_WITH_C2K.has(s.name.slice('--gamut--as-'.length)))
    : [];
  const m3OnlyShared = shareWithC2K
    ? srgb.ir.sharedHelperSteps.filter((s) => !SHARED_AS_WITH_C2K.has(s.name.slice('--gamut--as-'.length)))
    : srgb.ir.sharedHelperSteps;
  return compileFamilyClass({
    registers: srgb.ir.regSteps.map((s) => ({ name: s.name, syntax: '<color>', initial: 'transparent' })),
    rules: [
      ...(sharedForBoth.length ? [{ selector: '.minde-3d, .ciede2000-fit', decls: sharedForBoth }] : []),
      {
        selector: '.minde-3d',
        decls: [
          ...m3OnlyShared,
          ...srgb.ir.ownHelperSteps,
          ...srgb.ir.allColorSteps,
          { name: '--gamut-out', expr: wlMix(srgb.ir.outExpr) },
        ],
      },
    ],
    blocks: targetBlocks,
  });
}

export function ciede2000FitPart({ shared = true } = {}) {
  const built = buildDirectC2KSpec({
    prefix: '--gamut--c2-',
    sharedPrefix: shared ? '--gamut--as-' : null,
    steps: 4,
    relax: 0.75,
    targets: ALL_GMA_TARGETS,
  });
  return compilePartClass({
    name: 'ciede2000-fit',
    registers: built.registers,
    steps: built.steps,
    outExpr: built.outExpr,
    containers: built.targetContainers,
  });
}

export function cam16FitPart({ shareWithHct = true } = {}) {
  const built = buildCam16UcsSpec({
    prefix: '--gamut--uc-',
    targetPrefix: shareWithHct ? '--gamut--gt-' : null,
    sharedAd: shareWithHct ? '--gamut--mt-ad' : null,
    steps: 3,
    targets: ALL_GMA_TARGETS,
  });
  if (!shareWithHct) {
    return compilePartClass({
      name: 'cam16-fit',
      registers: built.registers,
      steps: built.steps,
      outExpr: built.outExpr,
      containers: built.targetContainers,
    });
  }
  const targetBlocks = ALL_GMA_TARGETS.map((dest) => ({
    at: `@container style(--gamut-target: ${dest})`,
    rules: [{ selector: '.cam16-fit, .hct', decls: gamutTransformDecls(dest, '--gamut--gt-') }],
  }));
  return compileFamilyClass({
    registers: built.registers,
    rules: [
      { selector: '.cam16-fit, .palette-step, .hct', decls: gamutTransformTemplates('--gamut--gt-') },
      { selector: '.cam16-fit', decls: [...built.steps, { name: '--gamut-out', expr: built.outExpr }] },
    ],
    blocks: targetBlocks,
  });
}

export function gmaDirectFunctions(pool) {
  // minde-3d: 2-step direct active-set Gauss-Newton from diagonal-GN warm-start x0 (all 5 --gamut-target gamuts)
  const m3Built = compileActiveSetGma({
    cls: '.minde-3d', prefix: '--gamut--m3-', sharedPrefix: '--gamut--as-', sharedCls: '.minde-3d',
    standalone: false, steps: 2, warmStart: true, barrierD: false, barrierS: false, barrierDx: false, unregLocals: true,
    paramTarget: true, weight: { prop: '--gamut-wl', initial: 1 },
  });
  const m3TargetContainers = ALL_GMA_TARGETS.map((dest) => ({
    cond: `style(--gamut-target: ${dest})`,
    steps: gamutTransformDecls(dest, '--gamut--as-'),
  }));
  const m3Helpers = applyTargetSelect(m3Built.ir.helperSteps, m3TargetContainers);
  const minde3dFn = compilePartFunction({
    name: 'minde-3d',
    fallback: 'in',
    args: ['--gamut-in', '--gamut-wl none'],
    registers: m3Built.ir.regSteps.map((s) => ({ name: s.name, syntax: '<color>', initial: 'transparent' })),
    steps: [...m3Helpers, ...m3Built.ir.allColorSteps],
    outExpr: `color-mix(in srgb-linear, ${m3Built.ir.outExpr} 100%, var(--gamut-in) 0%)`,
  }, pool);

  // ciede2000-fit: live-<color> direct 3D CIEDE2000 active-set GMA supporting all 5 --gamut-target gamuts
  const c2k = buildDirectC2KSpec({ prefix: '--gamut--c2-', sharedPrefix: null, steps: 4, relax: 0.75, targets: ALL_GMA_TARGETS });
  const ciede2000Fn = compilePartFunction({
    name: 'ciede2000-fit',
    fallback: 'in',
    args: ['--gamut-in'],
    registers: c2k.registers,
    steps: applyTargetSelect(c2k.steps, c2k.targetContainers),
    outExpr: c2k.outExpr,
  }, pool);

  // cam16-fit: live-<color> 3-step CAM16-UCS active-set GMA supporting all 5 --gamut-target gamuts
  const cam = buildCam16UcsSpec({ prefix: '--gamut--uc-', targetPrefix: null, sharedAd: null, steps: 3, targets: ALL_GMA_TARGETS });
  const cam16Fn = compilePartFunction({
    name: 'cam16-fit',
    fallback: 'in',
    args: ['--gamut-in'],
    registers: cam.registers,
    steps: applyTargetSelect(cam.steps, cam.targetContainers),
    outExpr: cam.outExpr,
  }, pool);

  return {
    helpersBefore: {},
    byPart: new Map([
      ['minde-3d', minde3dFn],
      ['ciede2000-fit', ciede2000Fn],
      ['cam16-fit', cam16Fn],
    ]),
  };
}
