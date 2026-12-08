// Next-generation 0-frame multi-gamut 3D gamut mapping parts in gamutant.css
// (5 targets: srgb, display-p3, rec2020, a98-rgb, prophoto-rgb):
//   .minde-3d       0-frame active-set Gauss-Newton in OkLab
//   .ciede2000-fit  0-frame hardware-ALU 5-step Heavy-Ball CNL 3D Minimum-CIEDE2000 mapper (0 @container, 12 @property)
//   .cam16-fit      0-frame hardware-ALU 3-step CNL 3D Minimum-CAM16-UCS (J'a'b') mapper (0 @container, 9 @property)
import { gamutTransformDecls } from './active-set-gma.mjs';
import { hwCam16FitPart, hwCam16FitSpec } from './cam16-fit-hw.mjs';
import { hwCiede2000FitPart, hwCiede2000FitSpec } from './ciede2000-hw.mjs';
import { noneHueGuardCss } from './common.mjs';
import { ALL_GMA_TARGETS, gamutTransformTemplates } from './direct-3d-gma.mjs';
import { hwMinde3dSpec, hwSharedActiveSetDecls } from './hw-alu.mjs';
import { compileFamilyClass, compilePartClass, compilePartFunction, selectIf } from './part-ir.mjs';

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
    rules: [{ selector: '.minde-3d', decls: gamutTransformDecls(dest, '--gamut--as-') }],
  }));
  return compileFamilyClass({
    rules: [{ selector: '.minde-3d', decls: hwSharedActiveSetDecls('--gamut--as-') }],
    blocks: targetBlocks,
  });
}

export function hctGamutTransformPart() {
  const targetBlocks = ALL_GMA_TARGETS.map((dest) => ({
    at: `@container style(--gamut-target: ${dest})`,
    rules: [{ selector: '.hct', decls: gamutTransformDecls(dest, '--gamut--gt-') }],
  }));
  return compileFamilyClass({
    rules: [
      { selector: '.palette-step, .hct', decls: gamutTransformTemplates('--gamut--gt-') },
    ],
    blocks: targetBlocks,
  });
}

export function minde3dPart({ sharedGuard = false } = {}) {
  const inVar = sharedGuard ? 'var(--gamut--aq-in)' : 'var(--gamut--hm-src)';
  const built = hwMinde3dSpec({
    prefix: '--gamut--hm-',
    steps: 3,
    inExpr: inVar,
  });
  const guardCss = sharedGuard ? '' : `${noneHueGuardCss('.minde-3d', { prop: '--gamut--hm-src', src: 'var(--gamut-in)', prefix: '--gamut--hmq-' })}\n`;
  return `${guardCss}${compilePartClass({
    name: 'minde-3d',
    publicRegisters: [{ name: '--gamut-out', syntax: '<color>', inherits: true, initial: 'transparent' }],
    registers: built.registers,
    steps: built.steps,
    outExpr: built.outExpr,
    containers: [],
  })}`;
}

export function ciede2000FitPart({ sharedGuardSelectors = null } = {}) {
  return hwCiede2000FitPart({ cls: 'ciede2000-fit', prefix: '--gamut--c', sharedGuardSelectors });
}

export function cam16FitPart() {
  return hwCam16FitPart({ cls: 'cam16-fit', prefix: '--gamut--uc-' });
}

export function gmaDirectFunctions(pool) {
  // minde-3d: hardware-ALU 3-step Heavy-Ball CNL 3D OKLab MINDE (all 5 --gamut-target gamuts, 0 @container, 0 exp/log/pow)
  const m3 = hwMinde3dSpec({ prefix: '--gamut--hm-', steps: 3, inExpr: 'var(--gamut-in)' });
  const minde3dFn = compilePartFunction({
    name: 'minde-3d',
    fallback: 'in',
    args: ['--gamut-in', '--gamut-wl none'],
    registers: m3.registers,
    steps: m3.steps,
    outExpr: m3.outExpr,
  }, pool);

  // ciede2000-fit: hardware-ALU 5-step Heavy-Ball CNL 3D CIEDE2000 GMA (all 5 --gamut-target gamuts, 0 @container)
  const c2k = hwCiede2000FitSpec({ prefix: '--gamut--c', inExpr: 'var(--gamut-in)' });
  const ciede2000Fn = compilePartFunction({
    name: 'ciede2000-fit',
    fallback: 'in',
    args: ['--gamut-in'],
    registers: c2k.registers,
    steps: c2k.steps,
    outExpr: c2k.outExpr,
  }, pool);

  // cam16-fit: hardware-ALU 3-step CNL CAM16-UCS GMA (all 5 --gamut-target gamuts, 0 @container)
  const cam = hwCam16FitSpec({ prefix: '--gamut--uc-', inExpr: 'var(--gamut-in)' });
  const cam16Fn = compilePartFunction({
    name: 'cam16-fit',
    fallback: 'in',
    args: ['--gamut-in'],
    registers: cam.registers,
    steps: cam.steps,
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
