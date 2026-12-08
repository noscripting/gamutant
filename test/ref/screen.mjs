// The sheet as an sRGB screen runs it, on any screen: its (color-gamut: p3) branches turned off. A check that models an
// sRGB screen (sRGB bytes, WCAG 2's sRGB row) holds the sheet's sRGB branch with this; the P3 branch is held by
// test/readable-wide-check.mjs and test/ends-check.mjs on the screen the engine reports. Headless WebKit on a Mac with a
// Display P3 screen matches (color-gamut: p3), Chrome and Firefox don't: without
// this, every sRGB-screen check read WebKit's P3 branch (contrast-check: 350 of 4,096 off T1's shade at 4.5, 2026-11-23).
const WIDE = /@media\s*\(\s*color-gamut\s*:\s*(?:p3|rec2020)\s*\)/g;
const WIDE_IF = /\bmedia\(\s*color-gamut\s*:\s*(?:p3|rec2020)\s*\)/g;
export function srgbScreen(css) {
  const out = css.replace(WIDE, '@media not all').replace(WIDE_IF, 'media(not all)');
  if (/color-gamut/.test(out)) throw Error('srgbScreen: a color-gamut query this helper does not turn off');
  return out;
}
