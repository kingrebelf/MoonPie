import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { formatFindings, scanSource, scanTree } from './colour-lint';

/** Files that DEFINE colours, each with the reason. Everything else in src/ must use tokens. */
export const UI_COLOUR_ALLOW: Record<string, string> = {
  'styles/tokens.css': 'the Moon-Pie tokens themselves',
  'theme/moonpie.ts': 'the Moon-Pie palette as data (kept equal to tokens.css by theme.test.ts)',
  'theme/palettes.ts': 'recipes of the built-in palettes',
  'theme/palettes.css': 'generated from the recipes',
  'theme/palettes.generated.ts': 'generated swatches',
  'theme/generate.ts': 'the palette generator (anchors and fallbacks of the ramp)',
  'theme/color.ts': 'colour maths (examples in comments and constants)',
  'theme/series.ts': 'chart series validation rules',
  'theme/choice.ts': 'theme file defaults',
  'theme/AppearancePanel.tsx': 'the starting accent of a new custom theme',
  'charts/theme.ts': 'chart palette definitions and their canvas fallbacks',
  'brand/': 'the logo: brand colours, with palette hooks (--mp-logo-*)',
  'icons/KindBadge.tsx': 'the identity colour of each model kind (same in every palette, like the logo)',
  'decisions/demos/': 'scene paint of the Decisions live demos (a goblin, a lamp glow, a comic panel): same in every palette, like illustrations/',
  'illustrations/': 'scene paint: the pie keeps its brand colours; the night colours go through --mp-il-* (illustrations.test.ts)',
  'live/face.ts': 'skin, hair and eye paint of the Live mode faces, drawn on a hidden canvas and turned into ASCII art (same in every palette, like illustrations/)',
  'motion/index.tsx': 'starfield defaults used until the computed --mp-star / --mp-gold are read',
};

describe('no hard-coded colours in @moonpie/ui', () => {
  it('components use tokens', () => {
    const findings = scanTree(resolve(import.meta.dirname, '../src'), ['.ts', '.tsx', '.css'], UI_COLOUR_ALLOW);
    expect(findings.length, `hard-coded colours (use a --mp-* token, or see test/colour-lint.ts for what is allowed):\n${formatFindings(findings)}`).toBe(0);
  });

  it('the scanner knows a literal from a fallback', () => {
    const hits = (css: string): string[] => scanSource(css, 'x.css').map((f) => f.literal);
    expect(hits('a { color: #9d8cff; }')).toEqual(['#9d8cff']);
    expect(hits('a { color: #FFF; background: rgb(1, 2, 3); border-color: hsl(200 50% 50%); }')).toEqual(['#FFF', 'rgb(1, 2, 3)', 'hsl(200 50% 50%)']);
    expect(hits('a { color: var(--mp-on-strong, #fff); background: var(--mp-x, rgba(1, 2, 3, 0.5)); }')).toEqual([]);
    expect(hits('a { box-shadow: 0 1px 2px rgba(0, 0, 0, 0.4), 0 1px 0 rgba(255, 255, 255, 0.2) inset; }')).toEqual([]);
    expect(hits('a { box-shadow: 0 1px 2px rgba(8, 6, 30, 0.4); }')).toEqual(['rgba(8, 6, 30, 0.4)']);
    expect(hits('a { background: oklch(0 0 0 / 0.85); color: rgb(255 255 255 / 0.9); border-color: oklch(1 0 0 / 20%); }')).toEqual([]);
    expect(hits('a { color: oklch(0.98 0 0); background: oklch(0.16 0.01 280 / 0.72); }')).toEqual(['oklch(0.98 0 0)', 'oklch(0.16 0.01 280 / 0.72)']);
    expect(hits('a { mask-image: linear-gradient(#000, transparent); }')).toEqual([]);
    expect(hits('a { background: linear-gradient(#000, transparent); }')).toEqual(['#000']);
    expect(hits('/* #123456 */\na { color: red; } /* colour-ok: no */\n// #abcdef')).toEqual([]);
    expect(hits('a { fill: #14122f; } /* colour-ok: QR ink */')).toEqual([]);
    expect(hits("const c = cssVar(el, '--mp-violet', '#9d8cff');")).toEqual([]);
    expect(hits('a { color: oklch(from var(--mp-accent) 0.5 c h); background: color-mix(in srgb, var(--mp-violet) 40%, transparent); }')).toEqual([]);
    expect(hits('<a href="#section">&#8203;</a> #gal-1 id="#abcdefg"')).toEqual([]);
  });
});
