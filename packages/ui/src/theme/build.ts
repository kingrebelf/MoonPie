/**
 * Builds the two generated files of the theme system from the palette recipes: palettes.css (the token blocks of
 * every built-in palette) and palettes.generated.ts (their swatches). Only the tests import this module:
 * `UPDATE_PALETTES=1 npm test -w @moonpie/ui` rewrites the files, a plain test run fails when they are stale.
 */
import { BUILT_IN_PALETTE_IDS, DEFAULT_PALETTE, builtInVariants, swatchesOf } from './palettes';
import { tokensToCss } from './store';

const HEADER = '/* Generated from palettes.ts by `UPDATE_PALETTES=1 npm test -w @moonpie/ui`. Do not edit by hand. */';

/**
 * Selectors: `:root[data-palette]` themes the page; `[data-palette-scope][data-theme-scope]` themes one element
 * (the preview cards), which is also how the default palette can be shown inside a page that uses another one.
 */
export function buildPalettesCss(): string {
  const out: string[] = [HEADER, ''];
  for (const id of BUILT_IN_PALETTE_IDS) {
    const v = builtInVariants(id);
    if (!v) continue;
    const scope = (mode: 'dark' | 'light'): string => `[data-palette-scope='${id}'][data-theme-scope='${mode}']`;
    if (id === DEFAULT_PALETTE) {
      // The page itself takes these values from tokens.css; only the scoped form is needed here.
      out.push(`${scope('dark')} {\n  color-scheme: dark;\n${tokensToCss(v.dark)}\n}`, `${scope('light')} {\n  color-scheme: light;\n${tokensToCss(v.light)}\n}`, '');
      continue;
    }
    out.push(
      `:root[data-palette='${id}'],\n${scope('dark')} {\n${tokensToCss(v.dark)}\n}`,
      `:root[data-palette='${id}'][data-theme='light'],\n${scope('light')} {\n${tokensToCss(v.light)}\n}`,
      '',
    );
  }
  return out.join('\n');
}

export function buildSwatchesModule(): string {
  const rows = BUILT_IN_PALETTE_IDS.map((id) => {
    const v = builtInVariants(id);
    if (!v) return '';
    const list = (xs: readonly string[]): string => `[${xs.map((x) => `'${x}'`).join(', ')}]`;
    return `  '${id}': { dark: ${list(swatchesOf(v.dark))}, light: ${list(swatchesOf(v.light))} },`;
  });
  return `// Generated from palettes.ts by \`UPDATE_PALETTES=1 npm test -w @moonpie/ui\`. Do not edit by hand.\nexport const BUILT_IN_SWATCHES = {\n${rows.join('\n')}\n} as const;\n`;
}
