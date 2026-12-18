// Canonical CSS @supports engine-capability and quirk guards for gamutant.



// CSS Color 4 + Values 4 baseline: relative colors with none, srgb-linear, linear color-mix(), min/max/clamp in alpha,
// sign/log/exp/pow/hypot/mod/atan2/sqrt.
export const GUARD = '(color: color(from red srgb-linear calc(mod(atan2(r, g) / 1rad, 1)) calc(sign(b)) 0 / none))';

// CSS Values 5 inline if() (no else: a ';' inside a nested @supports test splits in PostCSS).
export const IF_SUPPORTS = '@supports (color: if(style(--a: b): red))';
export const NOT_IF_SUPPORTS = '@supports not (color: if(style(--a: b): red))';

// Safari 27.2 has alpha() but lacks the if() used by the WebKit hue repair.
// It also clamps negative Rec. 2020 and ProPhoto channels during conversion.
export const APPLE_SYSTEM_FONT = '(font: -apple-system-body)';
export const WEBKIT_WITHOUT_IF = `${APPLE_SYSTEM_FONT} and (${NOT_IF_SUPPORTS.slice('@supports '.length)})`;

// CSS Color 5 alpha() + non-WebKit — true in Chrome 159 and Firefox 162, false in WebKit 26.4/27.2

export const ALPHA_SUPPORTS = `@supports (color: alpha(from red / 0.5)) and (not ${APPLE_SYSTEM_FONT})`;
export const NOT_ALPHA_SUPPORTS = `@supports (not (color: alpha(from red / 0.5))) or ${APPLE_SYSTEM_FONT}`;
export const NOT_NATIVE_ALPHA_SUPPORTS = `@supports (not (color: alpha(from red / 0.5))) or (${WEBKIT_WITHOUT_IF})`;

// Gecko/Firefox quirk isolation (-moz-orient: inline): isolates Firefox alpha rounding (Q4/Q77) and

export const FIREFOX_SUPPORTS = '@supports (-moz-orient: inline)';
export const NOT_FIREFOX_SUPPORTS = '@supports not (-moz-orient: inline)';

// Chrome/non-Firefox non-WebKit alpha()-capable path (single-read .current resolution).
export const ALPHA_NOT_FIREFOX_SUPPORTS = `@supports (color: alpha(from red / 0.5)) and (not (-moz-orient: inline)) and (not ${APPLE_SYSTEM_FONT})`;

// CSS Color 4 display-p3-linear space support.
export const P3_LINEAR_SUPPORTS = '@supports (color: color(display-p3-linear 1 0 0))';

// CSS Color 5 3-argument color-mix() support (used by .color-equal).
export const COLOR_MIX_3_SUPPORTS = '@supports (color: color-mix(in srgb, red 50%, red 50%, red 0%))';
export const NOT_COLOR_MIX_3_SUPPORTS = '@supports not (color: color-mix(in srgb, red 50%, red 50%, red 0%))';

// CSS Values 4 typed division calc(10% / 1%) support.
export const NOT_PCT_DIV_SUPPORTS = '@supports not (flex-grow: calc(10% / 1%))';

// Guard for @function bodies relying on if(), alpha(), and alpha-2sec:6 (no Firefox Q4/Q77).
export const FN_SUPPORTS = `${IF_SUPPORTS} and (color: alpha(from red / 0.5)) and (not (-moz-orient: inline))`;

// Chrome-only @function / native sRGB gradient guard (excludes WebKit 27.2 and Firefox).
export const CHROME_FN_SUPPORTS = `${FN_SUPPORTS} and (not ${APPLE_SYSTEM_FONT})`;
