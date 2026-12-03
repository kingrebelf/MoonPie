/**
 * The palette generator: one accent (plus an optional second accent and surface tint) becomes the full `--mp-*`
 * colour ramp for dark and light, built in OKLCH on the lightness ladder of the original Moon-Pie theme and then
 * corrected for contrast. Every value is emitted as sRGB hex or `rgba()`, so old Chromium/Electron builds read it.
 *
 * The built-in palettes use the same generator with a hand-tuned recipe per mode (see palettes.ts).
 */
import { contrast, ensureContrast, hexToOklch, lch, normalizeHex, onColor, oklchToHex, rgba, type Oklch } from './color';
import { MOONPIE_DARK, MOONPIE_LIGHT, TOKEN_NAMES } from './moonpie';
import { SERIES_RULES, tuneSeries, type SeriesRules } from './series';

export type ResolvedMode = 'dark' | 'light';
export type TokenName = (typeof TOKEN_NAMES)[number];
/** Optional tokens a palette may add. Components fall back to the Moon-Pie brand colours when they are absent. */
export const EXTRA_TOKEN_NAMES = [
  'logo-ring-a', 'logo-ring-b', 'logo-ring-c', 'logo-glow-a', 'logo-glow-b', 'logo-moon', 'code-surface',
  // Fills that used to be literals: the gold button, marks on a strong accent, text on the brand gradient and on series fills.
  'gold-fill-a', 'gold-fill-b', 'gold-fill-hover-a', 'gold-fill-hover-b', 'on-gold', 'on-strong', 'on-brand', 'on-series',
] as const;
export type ExtraTokenName = (typeof EXTRA_TOKEN_NAMES)[number];
/** Token values keyed by name without the `--mp-` prefix. */
export type PaletteTokens = Record<TokenName, string> & Partial<Record<ExtraTokenName, string>>;
export interface PaletteVariants {
  dark: PaletteTokens;
  light: PaletteTokens;
}

/** What a person picks in the custom builder. */
export interface PaletteInput {
  /** Main accent, `#rrggbb`. Buttons, links, focus, selection, the lead of the gradients. */
  accent: string;
  /** Second accent (the "graham gold" role): highlights, stars, the far end of the brand gradient. */
  accent2?: string;
  /** Surface tint: its hue and chroma colour the page, cards and lines. */
  tint?: string;
}

/** Per-mode tuning knobs of a built-in palette. Everything is optional; unset knobs are derived. */
export interface ModeRecipe {
  /** Use these exact accents in this mode (still contrast-corrected). */
  accent?: string;
  accent2?: string;
  /** Surface hue in degrees and chroma multiplier (1 = as much tint as Moon-Pie has; 0 = neutral grey). */
  tintH?: number;
  tintC?: number;
  /** Added to the lightness of every surface (dark: lifts the night; light: negative values darken the paper). */
  lift?: number;
  /** Explicit page, card, raised and hover surfaces. */
  surfaces?: readonly [string, string, string, string];
  /** Explicit sky ramp (deepest to lightest in dark, darkest paper to lightest in light). */
  sky?: readonly [string, string, string, string];
  /** Top and middle stops of the sky gradient. */
  glow?: readonly [string, string];
  /** Ink hue and chroma multiplier, or four explicit inks. */
  inkH?: number;
  inkC?: number;
  ink?: readonly [string, string, string, string];
  /** Hairline colour and the three alphas of line-1..3. */
  line?: string;
  lineAlpha?: readonly [number, number, number];
  aurora?: readonly [string, string, string];
  auroraOpacity?: number;
  star?: string;
  /** Last word: raw token values, applied after everything else (not corrected; the tests check them). */
  overrides?: Partial<PaletteTokens>;
}

export interface PaletteRecipe extends PaletteInput {
  /** `aaa` raises every text minimum from 4.5:1 to 7:1 and marks from 3:1 to 4.5:1. */
  contrast?: 'aa' | 'aaa';
  dark?: ModeRecipe;
  light?: ModeRecipe;
}

const BASE_SERIES: Record<ResolvedMode, readonly string[]> = {
  dark: [1, 2, 3, 4, 5, 6, 7, 8].map((i) => MOONPIE_DARK[`series-${i}` as TokenName]),
  light: [1, 2, 3, 4, 5, 6, 7, 8].map((i) => MOONPIE_LIGHT[`series-${i}` as TokenName]),
};

const clamp = (x: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, x));
const ACHROMATIC = 0.02;

interface Resolved {
  accent: Oklch;
  accent2: Oklch;
  /** Hue used wherever the accent hue is needed but the accent is grey. */
  hue: number;
  grey: boolean;
  tintH: number;
  tintC: number;
}

function resolve(input: PaletteInput): Resolved {
  const accentHex = normalizeHex(input.accent) ?? MOONPIE_DARK.violet;
  const accent = hexToOklch(accentHex);
  const grey = accent.c < ACHROMATIC;
  const second = normalizeHex(input.accent2);
  const accent2: Oklch = second ? hexToOklch(second) : { l: 0.83, c: grey ? 0.1 : 0.117, h: grey ? 77 : accent.h + 150 };
  const hue = grey ? (accent2.c < ACHROMATIC ? 285 : accent2.h + 210) : accent.h;
  const tintHex = normalizeHex(input.tint);
  const tint = tintHex ? hexToOklch(tintHex) : null;
  return {
    accent,
    accent2,
    hue,
    grey,
    tintH: tint ? (tint.c < ACHROMATIC ? hue : tint.h) : hue,
    tintC: tint ? clamp(tint.c / 0.06, 0, 1.6) : grey ? 0 : 0.85,
  };
}

const shadowsDark = {
  'shadow-1': MOONPIE_DARK['shadow-1'],
  'shadow-2': MOONPIE_DARK['shadow-2'],
  'shadow-3': MOONPIE_DARK['shadow-3'],
};

function buildMode(mode: ResolvedMode, r: Resolved, recipe: ModeRecipe, aaa: boolean, darkAccent: { accent: string; strong: string; gold: string } | null): PaletteTokens {
  const dark = mode === 'dark';
  const T = aaa ? 7 : 4.5; // text
  const M = aaa ? 4.5 : 3; // marks, status
  const tH = recipe.tintH ?? r.tintH;
  const tC = recipe.tintC ?? (dark ? r.tintC : r.tintC * 0.9);
  const lift = recipe.lift ?? 0;
  const surf = (l: number, c: number): string => lch(clamp(l + lift, 0, 1), c * tC, tH);

  // Surfaces and sky, on Moon-Pie's lightness ladder.
  const sky = recipe.sky ?? (dark
    ? [surf(0.139, 0.043), surf(0.167, 0.049), surf(0.2, 0.058), surf(0.238, 0.074)]
    : [surf(0.94, 0.025), surf(0.96, 0.02), surf(0.977, 0.015), surf(0.994, 0.007)]);
  const [bg, s1, s2, s3] = recipe.surfaces ?? (dark
    ? [surf(0.157, 0.047), surf(0.201, 0.06), surf(0.235, 0.075), surf(0.276, 0.09)]
    : [surf(0.954, 0.022), surf(0.994, 0.007), surf(0.972, 0.016), surf(0.937, 0.027)]);
  const textOn = aaa ? [bg, s1, s2, s3] : [bg, s1, s2];

  // Ink.
  const inkC = recipe.inkC ?? (dark ? 1 : clamp(tC + 0.3, 0.25, 1));
  let inks: string[];
  if (recipe.ink) inks = [...recipe.ink];
  else if (dark) {
    const warm = recipe.inkH ?? r.accent2.h;
    const cool = recipe.inkH ?? tH + 10;
    const k = clamp(tC, 0, 1.2) * inkC;
    inks = [lch(0.966, 0.022 * inkC, warm), lch(0.829, 0.042 * k, cool), lch(0.667, 0.062 * k, cool), lch(0.535, 0.065 * k, cool)];
  } else {
    const h = recipe.inkH ?? r.hue + 12;
    inks = [lch(0.239, 0.067 * inkC, h), lch(0.4, 0.06 * inkC, h), lch(0.534, 0.054 * inkC, h), lch(0.671, 0.041 * inkC, h)];
  }
  const ink1 = ensureContrast(inks[0] as string, textOn, Math.max(T, aaa ? 12 : 7));
  const ink2 = ensureContrast(inks[1] as string, textOn, T);
  const ink3 = ensureContrast(inks[2] as string, textOn, T);
  const ink4 = ensureContrast(inks[3] as string, [s1], aaa ? 4.5 : 2.6);

  // Accents.
  const accentIn = recipe.accent ? hexToOklch(recipe.accent) : { ...r.accent, l: dark ? clamp(r.accent.l, 0.7, 0.86) : clamp(r.accent.l, 0.42, 0.56) };
  let accent = ensureContrast(oklchToHex(accentIn), [bg, s1, s2], T);
  const aL = hexToOklch(accent);
  let strong = oklchToHex({ l: aL.l - (dark ? 0.094 : 0.063), c: aL.c * (dark ? 1.15 : 1), h: aL.h });
  const darkInk = dark ? lch(0.19, 0.056 * clamp(tC, 0, 1.2), tH) : ink1;
  const onAccent = onColor([accent, strong], darkInk, '#ffffff', 1);
  // The fills move away from their text colour until the pair reads; on a dark page that makes them lighter, on
  // paper darker, so contrast against the surfaces only grows.
  // The primary button fades the accent 12% towards white at its top edge: leave room for that on paper.
  accent = ensureContrast(accent, onAccent, dark ? T : T * 1.12);
  strong = ensureContrast(strong, onAccent, T);

  const goldIn = recipe.accent2 ? hexToOklch(recipe.accent2) : { ...r.accent2, l: dark ? clamp(r.accent2.l, 0.74, 0.88) : clamp(r.accent2.l, 0.45, 0.58) };
  const gold = ensureContrast(oklchToHex(goldIn), aaa ? [bg, s1, s2] : [s1], T);
  const gL = hexToOklch(gold);
  const goldStrong = oklchToHex({ l: gL.l - (dark ? 0.067 : 0.052), c: gL.c * (dark ? 1.2 : 0.92), h: gL.h });
  /** A gold that stays bright in light mode: stars, gradient ends, soft fills. */
  const goldBright = dark ? gold : lch(0.68, Math.max(gL.c, 0.1) * 1.15, gL.h);

  const auroraC = r.grey ? 0.25 : 1;
  const aurora = recipe.aurora ?? (dark
    ? [lch(0.85, 0.119 * auroraC, r.hue - 114), lch(0.796, 0.111 * auroraC, r.hue - 43), lch(0.768, 0.146 * auroraC, r.hue + 15)]
    : [lch(0.626, 0.122 * auroraC, r.hue - 114), lch(0.575, 0.163 * auroraC, r.hue - 32), lch(0.573, 0.184 * auroraC, r.hue + 15)]);
  const [a1, a2, a3] = aurora as [string, string, string];

  const base = dark ? MOONPIE_DARK : MOONPIE_LIGHT;
  const status = (name: 'ok' | 'warn' | 'danger' | 'info'): string => ensureContrast(base[name], aaa ? [bg, s1, s2] : [s1, bg], M === 3 ? 3 : T);
  const ok = status('ok');
  const warn = status('warn');
  const danger = status('danger');
  const info = status('info');
  const softA = dark ? 0.14 : 0.11;

  // Lines.
  const lineBase = recipe.line ?? (dark ? lch(0.805, 0.105 * clamp(tC, 0, 1.2), tH + 8) : lch(0.327, 0.052 * clamp(tC + 0.2, 0, 1.2), tH));
  const la = recipe.lineAlpha ?? (dark ? [0.09, 0.16, 0.28] : [0.1, 0.17, 0.3]);

  // Charts.
  const chartSurface = dark ? (recipe.surfaces ? s1 : surf(0.207, 0.054)) : s1;
  const seriesRules: SeriesRules = aaa ? { ...SERIES_RULES, minContrast: 4.5 } : SERIES_RULES;
  const series = tuneSeries(BASE_SERIES[mode], chartSurface, seriesRules);
  const hC = clamp(aL.c / (dark ? 0.164 : 0.206), 0, 1.15);
  const heat = dark
    ? [sky[3], lch(0.345, 0.132 * hC, aL.h - 4), lch(0.492, 0.182 * hC, aL.h - 3), lch(0.67, 0.145 * hC, aL.h), gold]
    : [lch(0.942, 0.023 * hC, aL.h + 20), lch(0.848, 0.063 * hC, aL.h + 10), lch(0.697, 0.126 * hC, aL.h + 6), lch(0.527, 0.197 * hC, aL.h), goldBright];

  const glow = recipe.glow ?? (dark ? [surf(0.289, 0.099), surf(0.19, 0.057)] : [surf(0.975, 0.028), surf(0.955, 0.024)]);
  const deep = dark ? '#000000' : lch(0.24, 0.05 * inkC, recipe.inkH ?? r.hue + 12);

  const tokens: PaletteTokens = {
    'sky-0': sky[0], 'sky-1': sky[1], 'sky-2': sky[2], 'sky-3': sky[3],
    bg, 'surface-1': s1, 'surface-2': s2, 'surface-3': s3,
    'surface-glass': dark ? rgba(s2, 0.62) : rgba(s1, 0.78),
    'surface-inset': dark ? rgba(lch(clamp(0.128 + lift * 0.5, 0, 1), 0.04 * tC, tH), 0.55) : rgba(lch(0.5, 0.08 * clamp(tC, 0, 1.2), tH), 0.07),
    overlay: dark ? rgba(lch(0.11, 0.035 * tC, tH), 0.66) : rgba(deep, 0.4),
    'line-1': rgba(lineBase, la[0]), 'line-2': rgba(lineBase, la[1]), 'line-3': rgba(lineBase, la[2]),
    'ink-1': ink1, 'ink-2': ink2, 'ink-3': ink3, 'ink-4': ink4, 'ink-on-accent': onAccent,
    violet: accent, 'violet-strong': strong, 'violet-soft': rgba(accent, dark ? 0.16 : 0.11),
    gold, 'gold-strong': goldStrong, 'gold-soft': rgba(goldBright, dark ? 0.15 : 0.14),
    'aurora-1': a1, 'aurora-2': a2, 'aurora-3': a3,
    rose: ensureContrast(base.rose, [s1], M),
    accent, 'accent-strong': strong, 'accent-soft': rgba(accent, dark ? 0.16 : 0.11),
    focus: dark ? ensureContrast(oklchToHex({ l: 0.833, c: aL.c * 0.55, h: aL.h }), [bg, s1, s2, s3], M) : accent,
    ok, 'ok-soft': rgba(ok, softA), warn, 'warn-soft': rgba(dark ? warn : goldBright, dark ? 0.15 : 0.15),
    danger, 'danger-soft': rgba(danger, dark ? 0.15 : 0.1), info, 'info-soft': rgba(info, dark ? 0.14 : 0.1),
    idle: ink3, 'idle-soft': rgba(ink3, dark ? 0.14 : 0.12),
    'chart-surface': chartSurface,
    'series-1': series[0] as string, 'series-2': series[1] as string, 'series-3': series[2] as string, 'series-4': series[3] as string,
    'series-5': series[4] as string, 'series-6': series[5] as string, 'series-7': series[6] as string, 'series-8': series[7] as string,
    'series-other': ink4,
    'chart-grid': rgba(lineBase, dark ? 0.08 : 0.09), 'chart-axis': ink3, 'chart-cross': rgba(ink1, dark ? 0.5 : 0.45),
    'heat-0': heat[0] as string, 'heat-1': heat[1] as string, 'heat-2': heat[2] as string, 'heat-3': heat[3] as string, 'heat-4': heat[4] as string,
    ...(dark
      ? shadowsDark
      : {
          'shadow-1': `0 1px 2px ${rgba(lineBase, 0.08)}`,
          'shadow-2': `0 1px 2px ${rgba(lineBase, 0.06)}, 0 12px 28px -14px ${rgba(lineBase, 0.25)}`,
          'shadow-3': `0 2px 4px ${rgba(lineBase, 0.06)}, 0 30px 70px -24px ${rgba(deep, 0.35)}`,
        }),
    'glow-violet': dark
      ? `0 0 0 1px ${rgba(accent, 0.35)}, 0 8px 32px -8px ${rgba(strong, 0.55)}`
      : `0 0 0 1px ${rgba(accent, 0.3)}, 0 8px 26px -10px ${rgba(accent, 0.45)}`,
    'glow-gold': dark
      ? `0 0 0 1px ${rgba(gold, 0.35)}, 0 8px 32px -8px ${rgba(goldStrong, 0.45)}`
      : `0 0 0 1px ${rgba(goldBright, 0.3)}, 0 8px 26px -10px ${rgba(goldBright, 0.4)}`,
    // On paper the gradient carries white text (the sign-in button) and is used as text itself: end on the readable gold.
    'grad-brand': `linear-gradient(135deg, ${accent} 0%, ${dark ? a3 : ensureContrast(a3, [s1], M)} 45%, ${dark ? gold : goldStrong} 100%)`,
    'grad-aurora': `linear-gradient(120deg, ${a1} 0%, ${a2} 35%, ${accent} 65%, ${a3} 100%)`,
    'grad-card': dark
      ? `linear-gradient(180deg, ${rgba(surf(0.3, 0.1), 0.55)} 0%, ${rgba(s1, 0.72)} 100%)`
      : `linear-gradient(180deg, ${rgba(s1, 0.95)} 0%, ${rgba(s2, 0.9)} 100%)`,
    'grad-sky': `radial-gradient(120% 80% at 50% -10%, ${glow[0]} 0%, ${glow[1]} 45%, ${sky[0]} 100%)`,
    star: recipe.star ?? (dark ? lch(0.97, 0.035, r.accent2.h) : goldBright),
    'aurora-opacity': String(recipe.auroraOpacity ?? (dark ? 0.55 : 0.28)),
  };

  // The logo tile is a night scene in both modes, so its ring and glow take the dark accents.
  const logoAccent = darkAccent ?? { accent, strong, gold };
  const lg = hexToOklch(logoAccent.gold);
  tokens['logo-ring-a'] = logoAccent.gold;
  tokens['logo-ring-b'] = lch(0.925, Math.min(lg.c, 0.09), lg.h);
  tokens['logo-ring-c'] = dark ? a3 : lch(0.768, 0.146 * auroraC, hexToOklch(a3).h);
  tokens['logo-glow-a'] = logoAccent.accent;
  tokens['logo-glow-b'] = logoAccent.strong;
  tokens['logo-moon'] = tokens['logo-ring-b'];
  tokens['code-surface'] = dark ? lch(clamp(0.165 + lift, 0, 1), 0.05 * tC, tH) : s2;

  // The gold button is a bright fill in both modes (it is the "treat" button), in the palette's second accent.
  const fillB = oklchToHex({ l: clamp(gL.l, 0.76, 0.84), c: Math.max(gL.c, dark ? 0 : 0.1), h: gL.h });
  const fB = hexToOklch(fillB);
  const fillA = oklchToHex({ l: Math.min(0.93, fB.l + 0.08), c: fB.c * 0.8, h: fB.h });
  tokens['gold-fill-a'] = fillA;
  tokens['gold-fill-b'] = fillB;
  tokens['gold-fill-hover-a'] = oklchToHex({ l: Math.min(0.95, fB.l + 0.11), c: fB.c * 0.7, h: fB.h });
  tokens['gold-fill-hover-b'] = oklchToHex({ l: Math.min(0.9, fB.l + 0.035), c: fB.c * 0.92, h: fB.h });
  tokens['on-gold'] = onColor([fillA, fillB], lch(0.2, 0.04, gL.h), '#ffffff', T);
  tokens['on-strong'] = onAccent;
  const brandStops = [accent, dark ? a3 : ensureContrast(a3, [s1], M), dark ? gold : goldStrong];
  tokens['on-brand'] = onColor(brandStops, darkInk, '#ffffff', 1);
  tokens['on-series'] = onColor(series, lch(0.16, 0.03, tH), '#ffffff', 1);

  return recipe.overrides ? ({ ...tokens, ...recipe.overrides } as PaletteTokens) : tokens;
}

/**
 * Generate both variants of a palette. Accepts a plain `{ accent, accent2?, tint? }` or a full recipe.
 * Guarantees (checked by test/theme.test.ts for nasty inputs too): ink-1..3 reach 4.5:1 on the page, cards and
 * raised surfaces; the accent reaches 4.5:1 as text on them; text on a filled accent reaches 4.5:1; status colours
 * reach 3:1; the chart series pass `SERIES_RULES`. Invalid colours fall back to the Moon-Pie violet.
 */
export function generatePalette(input: PaletteInput | PaletteRecipe): PaletteVariants {
  const recipe = input as PaletteRecipe;
  const r = resolve(input);
  const aaa = recipe.contrast === 'aaa';
  const dark = buildMode('dark', r, recipe.dark ?? {}, aaa, null);
  const light = buildMode('light', r, recipe.light ?? {}, aaa, { accent: dark.accent, strong: dark['accent-strong'], gold: dark.gold });
  return { dark, light };
}

export interface ContrastReading {
  id: string;
  label: string;
  fg: string;
  bg: string;
  ratio: number;
  /** The minimum this pair should reach. */
  min: number;
  pass: boolean;
}

/** The contrast pairs worth showing a person (and the ones the tests enforce) for one variant of a palette. */
export function readContrast(t: PaletteTokens, level: 'aa' | 'aaa' = 'aa'): ContrastReading[] {
  const T = level === 'aaa' ? 7 : 4.5;
  const pair = (id: string, label: string, fg: string, bg: string, min: number): ContrastReading => {
    const ratio = contrast(fg, bg);
    return { id, label, fg, bg, ratio, min, pass: ratio >= min };
  };
  return [
    pair('ink-1/bg', 'Text on the page', t['ink-1'], t.bg, T),
    pair('ink-1/surface-1', 'Text on cards', t['ink-1'], t['surface-1'], T),
    pair('ink-2/surface-1', 'Secondary text on cards', t['ink-2'], t['surface-1'], T),
    pair('ink-3/surface-1', 'Quiet text on cards', t['ink-3'], t['surface-1'], T),
    pair('ink-3/bg', 'Quiet text on the page', t['ink-3'], t.bg, T),
    pair('ink-3/surface-2', 'Quiet text on raised surfaces', t['ink-3'], t['surface-2'], T),
    pair('accent/surface-1', 'Accent text on cards', t.accent, t['surface-1'], T),
    pair('accent/bg', 'Accent text on the page', t.accent, t.bg, T),
    pair('on-accent/accent', 'Text on accent buttons', t['ink-on-accent'], t.accent, T),
    pair('on-accent/accent-strong', 'Text on pressed accent', t['ink-on-accent'], t['accent-strong'], T),
    pair('gold/surface-1', 'Second accent on cards', t.gold, t['surface-1'], T),
  ];
}
