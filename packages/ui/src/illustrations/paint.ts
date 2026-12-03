/*
 * Palette-aware paint for the illustrations.
 *
 * The scenes were drawn for Moon-Pie's night sky: about sixty violet and indigo literals. Each of those is now
 * written as `var(--mp-il-<hex>, #<hex>)`. With the Moon-Pie palette (or outside a themed page) no such variable
 * exists and the literal paints, so the default look is untouched. Under any other palette `illustrations.css`
 * defines every variable as the same lightness and proportional chroma on the hue of that palette's accent
 * (`oklch(from var(--mp-accent-strong) L calc(c * k) h)`), so the sky, ground, clouds and trim follow the theme.
 * The pie, the marshmallow, the bakery lights and the mint / ice / rose cast keep their brand colours.
 *
 * `NIGHT` is the list; the block in illustrations.css is generated from it (test/illustrations.test.ts keeps the
 * two equal; run with UPDATE_ILLUSTRATIONS=1 to rewrite it).
 */
import { hexToOklch } from '../theme/color';

/** Every violet / indigo literal of the scenes (OKLCH hue 277 to 312, the orchid aurora colour excepted). */
export const NIGHT = [
  '#05041a', '#07061a', '#0a0922', '#0c0b26', '#100e2e', '#141040', '#14122f', '#17123a', '#17143a', '#1a1338', '#1a1648', '#1b1560', '#1b1845',
  '#1d1950', '#1e1a4e', '#241f58', '#2b2566', '#2c2770', '#37327c', '#3a3380', '#3d2f9c', '#3d3688', '#3d3690', '#4a418f', '#5148a8', '#554da6',
  '#5a52ae', '#5c54b0', '#6552e6', '#6a5fc0', '#6f5cf0', '#6f66c8', '#7168c9', '#8177c9', '#8a80d0', '#8f7fd0', '#8f85e8', '#9a90f0',
  '#9d8cff', '#a79bff', '#b3a8ff', '#b3a9e4', '#b9acff', '#b9b0ec', '#b9b0f0', '#c9b8ff', '#cdb8e6', '#cfc8f5', '#cfc8ff', '#d8bfe9', '#e9e2ff',
] as const;

/** The accent the chroma factors are relative to: Moon-Pie's `--mp-violet-strong` (dark). */
export const NIGHT_REFERENCE = '#7c6af2';

/** `var(--mp-il-<hex>, #<hex>)` for a literal of `NIGHT`. */
export function night(hex: string): string {
  return `var(--mp-il-${hex.slice(1)}, ${hex})`;
}

export const NIGHT_BEGIN = '/* generated:night begin (UPDATE_ILLUSTRATIONS=1 npm test -w @moonpie/ui) */';
export const NIGHT_END = '/* generated:night end */';

/** The generated block of illustrations.css. */
export function buildNightCss(): string {
  const ref = hexToOklch(NIGHT_REFERENCE).c;
  const lines = NIGHT.map((hex) => {
    const { l, c } = hexToOklch(hex);
    return `    --mp-il-${hex.slice(1)}: oklch(from var(--mp-accent-strong) ${l.toFixed(3)} calc(c * ${(c / ref).toFixed(3)}) h);`;
  });
  return [
    NIGHT_BEGIN,
    '@supports (color: oklch(from red l c h)) {',
    "  [data-palette]:not([data-palette='moonpie']) .mp-illus {",
    ...lines,
    '  }',
    '}',
    NIGHT_END,
  ].join('\n');
}
