/**
 * The built-in palettes. `moonpie` is the original look and is defined by src/styles/tokens.css itself (its entry
 * here only mirrors those values for previews); every other palette is a hand-tuned recipe for the generator, and
 * its CSS lives in palettes.css (generated: `UPDATE_PALETTES=1 npm test -w @moonpie/ui`).
 */
import { generatePalette, type PaletteRecipe, type PaletteTokens, type PaletteVariants, type ResolvedMode } from './generate';
import { MOONPIE_DARK, MOONPIE_LIGHT } from './moonpie';
import { BUILT_IN_SWATCHES } from './palettes.generated';

export interface PaletteInfo {
  id: string;
  name: string;
  description: string;
  /** Preview colours per mode: page, card, accent, second accent, ink. */
  swatches: Record<ResolvedMode, readonly [string, string, string, string, string]>;
  /** `aaa` palettes hold 7:1 for text. */
  contrast: 'aa' | 'aaa';
  /** True for palettes a person made in the builder. */
  custom?: boolean;
}

export const DEFAULT_PALETTE = 'moonpie';

interface BuiltIn {
  id: string;
  name: string;
  description: string;
  recipe: PaletteRecipe | null;
}

const BUILT_INS: readonly BuiltIn[] = [
  { id: 'moonpie', name: 'Moon-Pie', description: 'The original: night-sky indigo, marshmallow cream and graham gold.', recipe: null },
  {
    id: 'aurora',
    name: 'Aurora',
    description: 'Northern lights: teal and spring green over a deep polar night.',
    recipe: {
      accent: '#3ddbc0',
      accent2: '#a5e86c',
      dark: { tintH: 222, tintC: 0.95, inkH: 170, inkC: 0.8, aurora: ['#3df2b4', '#3ec9f5', '#8f7dff'], auroraOpacity: 0.7, glow: ['#0f3a4a', '#0b1c2c'], star: '#e6fff6' },
      light: { accent: '#0a7d6f', accent2: '#4c7a12', tintH: 178, tintC: 0.85, inkH: 215, aurora: ['#12a886', '#1c8fd0', '#6a5ed6'], auroraOpacity: 0.3 },
    },
  },
  {
    id: 'strawberry',
    name: 'Strawberry Shortcake',
    description: 'Strawberry pink on whipped cream, with a berry-jam night.',
    recipe: {
      accent: '#ff86ad',
      accent2: '#ffd9a1',
      dark: { tintH: 352, tintC: 0.8, inkH: 60, aurora: ['#ffc9a8', '#ff7fb0', '#d68cff'], auroraOpacity: 0.5, glow: ['#4a1a36', '#1f0d1c'], star: '#fff0e0' },
      light: { accent: '#c9245f', accent2: '#9c5a12', tintH: 62, tintC: 1.25, inkH: 350, inkC: 0.9, aurora: ['#ff9db8', '#ffb86b', '#e06fb0'], auroraOpacity: 0.34, glow: ['#fff1ec', '#fdeadf'] },
    },
  },
  {
    id: 'blueberry',
    name: 'Blueberry',
    description: 'Deep blueberry blue with a lilac bloom.',
    recipe: {
      accent: '#7aa2ff',
      accent2: '#d6a4ff',
      dark: { tintH: 264, tintC: 1.3, inkH: 250, inkC: 0.7, aurora: ['#5cc8ff', '#5c7dff', '#b38cff'], auroraOpacity: 0.55, glow: ['#1c2a78', '#0c1238'], star: '#eaf0ff' },
      light: { accent: '#2f55d4', accent2: '#8a3fc4', tintH: 262, tintC: 1.1, inkH: 265, aurora: ['#3aa0e8', '#4a63e0', '#9a5fe0'], auroraOpacity: 0.26 },
    },
  },
  {
    id: 'mint-chip',
    name: 'Mint Chip',
    description: 'Cool mint with dark chocolate chips.',
    recipe: {
      accent: '#84ecc0',
      accent2: '#d8a47c',
      dark: { tintH: 55, tintC: 0.42, lift: 0.006, inkH: 150, inkC: 0.7, aurora: ['#8ff0c8', '#58d6b0', '#c9a27e'], auroraOpacity: 0.36, glow: ['#24362c', '#17130f'], star: '#ecfff4', line: '#bfe6d2' },
      light: { accent: '#0b7a58', accent2: '#7a4a26', tintH: 160, tintC: 1.0, inkH: 50, inkC: 0.8, aurora: ['#3fc79a', '#63c9c0', '#a8794f'], auroraOpacity: 0.3, line: '#4a3323' },
    },
  },
  {
    id: 'salted-caramel',
    name: 'Salted Caramel',
    description: 'Warm amber, toffee and burnt sugar, with a pinch of sea salt in the sky.',
    recipe: {
      accent: '#f2ab55',
      accent2: '#f0957c',
      dark: { tintH: 58, tintC: 0.72, inkH: 80, inkC: 0.9, aurora: ['#ffcf8a', '#a9d6e8', '#e8894a'], auroraOpacity: 0.4, glow: ['#4a2c12', '#1c120a'], star: '#fff2d6' },
      light: { accent: '#9a5206', accent2: '#a8432c', tintH: 76, tintC: 1.6, inkH: 55, inkC: 0.9, aurora: ['#f0a64a', '#5fb4d0', '#c8642e'], auroraOpacity: 0.3 },
    },
  },
  {
    id: 'red-velvet',
    name: 'Red Velvet',
    description: 'Deep cocoa red under cream-cheese frosting.',
    recipe: {
      accent: '#ff7386',
      accent2: '#f6e3c5',
      dark: { tintH: 14, tintC: 0.85, inkH: 70, aurora: ['#ff8f7a', '#e0456b', '#b8508f'], auroraOpacity: 0.42, glow: ['#521420', '#200a10'], star: '#fff1e0' },
      light: { accent: '#ad1f33', accent2: '#8a5a1a', tintH: 70, tintC: 0.9, inkH: 15, inkC: 0.85, aurora: ['#e86a6a', '#d0456b', '#c98a5a'], auroraOpacity: 0.26, glow: ['#fff4ef', '#fbeae4'] },
    },
  },
  {
    id: 'lavender-haze',
    name: 'Lavender Haze',
    description: 'Soft lavender and dusk pink in a light mist.',
    recipe: {
      accent: '#bfa8ff',
      accent2: '#f7b7d7',
      dark: { tintH: 302, tintC: 0.62, lift: 0.022, inkH: 310, inkC: 0.8, aurora: ['#f0a8d8', '#a8b4ff', '#c79bff'], auroraOpacity: 0.5, glow: ['#3a2a5c', '#1c1730'], star: '#f6ecff' },
      light: { accent: '#6d48c8', accent2: '#b03a7c', tintH: 305, tintC: 1.35, inkH: 300, aurora: ['#e08fc4', '#8f9cf0', '#a57be6'], auroraOpacity: 0.3 },
    },
  },
  {
    id: 'matcha',
    name: 'Matcha',
    description: 'Stone-ground green tea with roasted hojicha.',
    recipe: {
      accent: '#aed46f',
      accent2: '#e2ae78',
      dark: { tintH: 138, tintC: 0.5, inkH: 105, inkC: 0.9, aurora: ['#c6e07a', '#6fc48a', '#e2ae78'], auroraOpacity: 0.36, glow: ['#243a22', '#111a12'], star: '#f4fbe4' },
      light: { accent: '#4c7410', accent2: '#8a5320', tintH: 112, tintC: 1.15, inkH: 140, inkC: 0.8, aurora: ['#9cc24a', '#5fae7a', '#c9945a'], auroraOpacity: 0.3 },
    },
  },
  {
    id: 'ocean',
    name: 'Ocean',
    description: 'Clear cyan water over the deep, with a coral reef.',
    recipe: {
      accent: '#3fc1f5',
      accent2: '#ffa58a',
      dark: { tintH: 240, tintC: 1.05, inkH: 215, inkC: 0.7, aurora: ['#3fe0d0', '#3f9df5', '#5c7cf0'], auroraOpacity: 0.6, glow: ['#0c3a66', '#081a33'], star: '#e6f7ff' },
      light: { accent: '#0b6aa8', accent2: '#c2452a', tintH: 222, tintC: 1.1, inkH: 240, aurora: ['#19b5b0', '#2f8fe0', '#4f6fe0'], auroraOpacity: 0.3, glow: ['#eef9ff', '#e4f2fb'] },
    },
  },
  {
    id: 'sunset',
    name: 'Sunset',
    description: 'Burning orange into magenta over a dusky violet sky.',
    recipe: {
      accent: '#ff9254',
      accent2: '#ff6fb2',
      dark: { tintH: 318, tintC: 0.95, inkH: 70, aurora: ['#ffb24d', '#ff5c8a', '#b05cff'], auroraOpacity: 0.62, glow: ['#5c1d4a', '#24103a'], star: '#ffe9d2' },
      light: { accent: '#bf4a0c', accent2: '#c2247a', tintH: 58, tintC: 1.35, inkH: 330, inkC: 0.9, aurora: ['#ff9a4a', '#f0508a', '#b060e0'], auroraOpacity: 0.34, glow: ['#fff0e2', '#fde6dc'] },
    },
  },
  {
    id: 'graphite',
    name: 'Graphite',
    description: 'Neutral greys and a quiet steel accent. No colour cast.',
    recipe: {
      accent: '#c4cbd6',
      accent2: '#e0c9a0',
      dark: { tintH: 255, tintC: 0.1, lift: 0.01, inkH: 255, inkC: 0.3, aurora: ['#9aa6b8', '#7d8798', '#b8b0a0'], auroraOpacity: 0.22, star: '#f2f4f7', line: '#d0d6e0' },
      light: { accent: '#3d4654', accent2: '#7a5c1e', tintH: 255, tintC: 0.14, inkH: 255, inkC: 0.25, aurora: ['#8f9aac', '#a0a8b8', '#b0a890'], auroraOpacity: 0.18, line: '#2c3038' },
    },
  },
  {
    id: 'midnight',
    name: 'Midnight',
    description: 'True black for OLED screens; a crisp near-white by day.',
    recipe: {
      accent: '#8fa6ff',
      accent2: '#ffd68a',
      dark: {
        tintH: 265, tintC: 0.3, surfaces: ['#000000', '#0a0a0d', '#131318', '#1d1d25'], sky: ['#000000', '#000000', '#050507', '#0a0a0d'], glow: ['#000000', '#000000'],
        inkH: 265, inkC: 0.4, aurora: ['#5c7cff', '#3a4a9a', '#7a5cd6'], auroraOpacity: 0.16, star: '#ffffff', line: '#c4c8e0', lineAlpha: [0.11, 0.19, 0.32],
      },
      light: {
        accent: '#3550d8', accent2: '#8a5a06', tintH: 265, tintC: 0.12, surfaces: ['#f7f8fa', '#ffffff', '#f3f4f7', '#e9ebf0'], sky: ['#f1f2f5', '#f5f6f8', '#fafafb', '#ffffff'],
        glow: ['#ffffff', '#f7f8fa'], inkH: 265, inkC: 0.5, aurora: ['#7f95ff', '#a0b4ff', '#b8a0f0'], auroraOpacity: 0.14, line: '#1c2030',
      },
    },
  },
  {
    id: 'neon-circuit',
    name: 'Neon Circuit',
    description: 'Cyan and magenta neon on a near-black circuit board, with the glitch logo. Best at night.',
    recipe: {
      accent: '#3fe6ff',
      accent2: '#ff5ad9',
      dark: {
        tintH: 235, tintC: 0.45, surfaces: ['#05060a', '#0b0d14', '#12151f', '#1a1e2b'], sky: ['#020306', '#04050a', '#080a12', '#0e111b'], glow: ['#0b1a2b', '#05070d'],
        inkH: 200, inkC: 0.5, line: '#9fe9ff', lineAlpha: [0.1, 0.17, 0.3], aurora: ['#00e5ff', '#ff2bd6', '#6a5cff'], auroraOpacity: 0.28, star: '#d8fbff',
      },
      light: {
        accent: '#00758c', accent2: '#b0128f', tintH: 215, tintC: 0.5, inkH: 230, inkC: 0.6, aurora: ['#19c4dc', '#e04fbf', '#6f6af0'], auroraOpacity: 0.22, glow: ['#f1f8fb', '#e8f1f6'],
      },
    },
  },
  {
    id: 'high-contrast',
    name: 'High Contrast',
    description: 'Maximum legibility: WCAG AAA (7:1) text in both modes, strong borders.',
    recipe: {
      accent: '#8ad8ff',
      accent2: '#ffe066',
      contrast: 'aaa',
      dark: {
        tintH: 250, tintC: 0, surfaces: ['#000000', '#0a0a0a', '#141414', '#1f1f1f'], sky: ['#000000', '#000000', '#000000', '#0a0a0a'], glow: ['#000000', '#000000'],
        ink: ['#ffffff', '#ededed', '#d0d0d0', '#a8a8a8'], line: '#ffffff', lineAlpha: [0.3, 0.5, 0.78],
        aurora: ['#8ad8ff', '#ffe066', '#ffffff'], auroraOpacity: 0.06, star: '#ffffff',
      },
      light: {
        accent: '#0038b8', accent2: '#6b3a00', tintH: 250, tintC: 0, surfaces: ['#ffffff', '#ffffff', '#f4f4f4', '#e9e9e9'], sky: ['#ffffff', '#ffffff', '#ffffff', '#ffffff'], glow: ['#ffffff', '#ffffff'],
        ink: ['#000000', '#1a1a1a', '#333333', '#555555'], line: '#000000', lineAlpha: [0.34, 0.58, 0.85],
        aurora: ['#0038b8', '#6b3a00', '#000000'], auroraOpacity: 0.03, star: '#6b3a00',
      },
    },
  },
];

const cache = new Map<string, PaletteVariants>();

function variantsOf(p: BuiltIn): PaletteVariants {
  let v = cache.get(p.id);
  if (!v) {
    v = p.recipe ? generatePalette(p.recipe) : { dark: { ...MOONPIE_DARK }, light: { ...MOONPIE_LIGHT } };
    cache.set(p.id, v);
  }
  return v;
}

/** Swatch colours of a set of tokens: page, card, accent, second accent, ink. */
export function swatchesOf(t: PaletteTokens): readonly [string, string, string, string, string] {
  return [t.bg, t['surface-1'], t.accent, t.gold, t['ink-1']];
}

type Swatches = PaletteInfo['swatches'];

/**
 * Swatches of a built-in palette. They come from palettes.generated.ts so that listing palettes (the quick
 * switcher, the first paint) never runs the generator; the generator is the fallback and what the tests compare.
 */
export function builtInSwatches(id: string): Swatches | null {
  const stored = (BUILT_IN_SWATCHES as Record<string, Swatches | undefined>)[id];
  if (stored) return stored;
  const v = builtInVariants(id);
  return v ? { dark: swatchesOf(v.dark), light: swatchesOf(v.light) } : null;
}

function infoOf(p: BuiltIn): PaletteInfo {
  return { id: p.id, name: p.name, description: p.description, swatches: builtInSwatches(p.id) as Swatches, contrast: p.recipe?.contrast ?? 'aa' };
}

/** Ids of the built-in palettes, in display order. */
export const BUILT_IN_PALETTE_IDS: readonly string[] = BUILT_INS.map((p) => p.id);

export function isBuiltInPalette(id: string): boolean {
  return BUILT_INS.some((p) => p.id === id);
}

/** The built-in palettes: id, name, one-line description and swatches. */
export function listBuiltInPalettes(): PaletteInfo[] {
  return BUILT_INS.map(infoOf);
}

/** Both token sets of a built-in palette, or null for an unknown id. Computed once per palette. */
export function builtInVariants(id: string): PaletteVariants | null {
  const p = BUILT_INS.find((x) => x.id === id);
  return p ? variantsOf(p) : null;
}

/** The recipe of a built-in palette (null for `moonpie`, whose values are the stylesheet's own). */
export function builtInRecipe(id: string): PaletteRecipe | null {
  return BUILT_INS.find((x) => x.id === id)?.recipe ?? null;
}
