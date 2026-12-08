// Next-generation 0-frame multi-gamut 3D gamut mapping parts in gamutant.css
// (5 targets: srgb, display-p3, rec2020, a98-rgb, prophoto-rgb):
//   .minde-3d       0-frame active-set Gauss-Newton in OkLab (shared IN/OUT/di target matrices)
//   .ciede2000-fit  0-frame direct-<color> 3D Minimum-CIEDE2000 mapper (shares --gamut--as-* & target blocks with .minde-3d)
//   .cam16-fit      0-frame direct-<color> 3D Minimum-CAM16-UCS (J'a'b') mapper (shares --gamut--gt-* & --gamut--mt-ad with .hct)
import { compileActiveSetGma, gamutTransformDecls } from './active-set-gma.mjs';
import { noneHueGuardCss } from './common.mjs';
import { ALL_GMA_TARGETS, buildCam16UcsSpec, gamutTransformTemplates } from './direct-3d-gma.mjs';
import { hwCiede2000FitSpec, hwMinde3dPart, hwMinde3dSpec, hwSharedActiveSetDecls } from './hw-alu.mjs';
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

export function sharedActiveSetPart() {
  const targetBlocks = ALL_GMA_TARGETS.map((dest) => ({
    at: `@container style(--gamut-target: ${dest})`,
    rules: [{ selector: '.minde-3d, .ciede2000-fit', decls: gamutTransformDecls(dest, '--gamut--as-') }],
  }));
  return compileFamilyClass({
    rules: [{ selector: '.minde-3d, .ciede2000-fit', decls: hwSharedActiveSetDecls('--gamut--as-') }],
    blocks: targetBlocks,
  });
}

export function minde3dPart({ shared = false } = {}) {
  const built = hwMinde3dSpec({
    prefix: '--gamut--hm-',
    sharedPrefix: shared ? '--gamut--as-' : null,
    steps: 3,
    targets: ALL_GMA_TARGETS,
    inExpr: 'var(--gamut--hm-src)',
  });
  return `${noneHueGuardCss('.minde-3d', { prop: '--gamut--hm-src', src: 'var(--gamut-in)', prefix: '--gamut--hmq-' })}\n${compilePartClass({
    name: 'minde-3d',
    publicRegisters: [{ name: '--gamut-out', syntax: '<color>', inherits: true, initial: 'transparent' }],
    registers: built.registers,
    steps: built.steps,
    outExpr: built.outExpr,
    containers: built.targetContainers,
  })}`;
}

export function ciede2000FitPart({ shared = false } = {}) {
  const built = hwCiede2000FitSpec({
    prefix: '--gamut--hc-',
    sharedPrefix: shared ? '--gamut--as-' : null,
    steps: 4,
    relax: 0.75,
    targets: ALL_GMA_TARGETS,
    inExpr: 'var(--gamut--c2q-in)',
  });
  return `${noneHueGuardCss('.ciede2000-fit', { prop: '--gamut--c2q-in', src: 'var(--gamut-in, lch(var(--gamut-c2k-l, 55) var(--gamut-c2k-c, 110) var(--gamut-c2k-h, 40)))', prefix: '--gamut--c2q-' })}\n${compilePartClass({
    name: 'ciede2000-fit',
    registers: built.registers,
    steps: built.steps,
    outExpr: built.outExpr,
    containers: built.targetContainers,
  })}`;
}

export function cam16FitPart({ shareWithHct = true } = {}) {
  const built = buildCam16UcsSpec({
    prefix: '--gamut--uc-',
    targetPrefix: shareWithHct ? '--gamut--gt-' : null,
    sharedAd: shareWithHct ? '--gamut--mt-ad' : null,
    steps: 3,
    targets: ALL_GMA_TARGETS,
    input: '--gamut--uc-in',
  });
  const nh = noneHueGuardCss('.cam16-fit', { prop: '--gamut--uc-in', src: 'var(--gamut-in, transparent)', prefix: '--gamut--ucq-' });
  if (!shareWithHct) {
    return `${nh}\n${compilePartClass({
      name: 'cam16-fit',
      registers: built.registers,
      steps: built.steps,
      outExpr: built.outExpr,
      containers: built.targetContainers,
    })}`;
  }
  const targetBlocks = ALL_GMA_TARGETS.map((dest) => ({
    at: `@container style(--gamut-target: ${dest})`,
    rules: [{ selector: '.cam16-fit, .hct', decls: gamutTransformDecls(dest, '--gamut--gt-') }],
  }));
  return `${nh}\n${compileFamilyClass({
    registers: built.registers,
    rules: [
      { selector: '.cam16-fit, .palette-step, .hct', decls: gamutTransformTemplates('--gamut--gt-') },
      { selector: '.cam16-fit', decls: [...built.steps, { name: '--gamut-out', expr: built.outExpr }] },
    ],
    blocks: targetBlocks,
  })}`;
}

export function gmaDirectFunctions(pool) {
  // minde-3d: 3-vector Gram hardware-ALU active-set Gauss-Newton in OkLab (all 5 --gamut-target gamuts)
  const m3 = hwMinde3dSpec({ prefix: '--gamut--hm-', steps: 3, targets: ALL_GMA_TARGETS });
  const minde3dFn = compilePartFunction({
    name: 'minde-3d',
    fallback: 'in',
    args: ['--gamut-in', '--gamut-wl none'],
    registers: m3.registers,
    steps: applyTargetSelect(m3.steps, m3.targetContainers),
    outExpr: m3.outExpr,
  }, pool);

  // ciede2000-fit: live-<color> 1-pass analytical-gradient 3D CIEDE2000 active-set GMA (all 5 --gamut-target gamuts)
  const c2k = hwCiede2000FitSpec({ prefix: '--gamut--hc-', steps: 4, relax: 0.75, targets: ALL_GMA_TARGETS });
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
