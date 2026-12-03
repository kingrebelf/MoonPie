/**
 * The theme choice: the one serialisable object that is saved (localStorage, the account, a desktop settings file)
 * and the helpers that validate it, including theme files people export and import. No DOM.
 */
import { normalizeHex } from './color';
import { generatePalette, type PaletteInput, type PaletteVariants } from './generate';
import { DEFAULT_PALETTE, builtInSwatches, builtInVariants, isBuiltInPalette, listBuiltInPalettes, swatchesOf, type PaletteInfo } from './palettes';

export type ThemeMode = 'light' | 'dark' | 'system';
export type BackgroundEffects = 'full' | 'subtle' | 'off';
/** The faint circuit-board traces behind the pages. */
export type CircuitTraces = 'on' | 'off';
/** `system` follows the OS "reduce motion" setting. */
export type MotionPref = 'system' | 'full' | 'reduced';
export type Density = 'comfortable' | 'compact';
export type CornerRadius = 'soft' | 'round' | 'sharp';

export const THEME_VERSION = 1;
export const FONT_SCALE_MIN = 90;
export const FONT_SCALE_MAX = 120;
export const MAX_CUSTOM_THEMES = 24;
const CUSTOM_PREFIX = 'custom:';

/** A palette made in the builder. Only the three colours are stored; the ramp is regenerated from them. */
export interface CustomTheme extends PaletteInput {
  /** Short id, unique among this person's custom themes. */
  id: string;
  name: string;
}

export interface ThemeChoice {
  v: typeof THEME_VERSION;
  mode: ThemeMode;
  /** A built-in palette id, or `custom:<id>` for one of `custom`. */
  palette: string;
  background: BackgroundEffects;
  /** Optional in stored data (choices saved before it existed read as `on`). */
  circuit?: CircuitTraces;
  motion: MotionPref;
  density: Density;
  radius: CornerRadius;
  /** Interface font size in percent, 90..120. */
  fontScale: number;
  custom: CustomTheme[];
  /** Epoch milliseconds of the last change made by a person; 0 for an untouched default. Newest wins on sync. */
  updated_at: number;
}

export const DEFAULT_THEME: ThemeChoice = Object.freeze({
  v: THEME_VERSION,
  mode: 'dark',
  palette: DEFAULT_PALETTE,
  background: 'full',
  circuit: 'on',
  motion: 'system',
  density: 'comfortable',
  radius: 'soft',
  fontScale: 100,
  custom: [],
  updated_at: 0,
}) as ThemeChoice;

const oneOf = <T extends string>(value: unknown, allowed: readonly T[], fallback: T): T => (allowed.includes(value as T) ? (value as T) : fallback);
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Trim, drop control characters, cap the length. */
export function cleanName(value: unknown, fallback = 'My theme'): string {
  if (typeof value !== 'string') return fallback;
  // eslint-disable-next-line no-control-regex
  const s = value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 40);
  return s || fallback;
}

function cleanCustom(value: unknown): CustomTheme | null {
  if (!isRecord(value)) return null;
  const accent = normalizeHex(value.accent);
  const id = typeof value.id === 'string' && /^[a-z0-9]{1,16}$/.test(value.id) ? value.id : null;
  if (!accent || !id) return null;
  const out: CustomTheme = { id, name: cleanName(value.name), accent };
  const accent2 = normalizeHex(value.accent2);
  const tint = normalizeHex(value.tint);
  if (accent2) out.accent2 = accent2;
  if (tint) out.tint = tint;
  return out;
}

export const customPaletteId = (id: string): string => `${CUSTOM_PREFIX}${id}`;
export const isCustomPaletteId = (palette: string): boolean => palette.startsWith(CUSTOM_PREFIX);

/** The custom theme a choice points at, or null when it uses a built-in palette. */
export function activeCustom(choice: ThemeChoice): CustomTheme | null {
  if (!isCustomPaletteId(choice.palette)) return null;
  const id = choice.palette.slice(CUSTOM_PREFIX.length);
  return choice.custom.find((c) => c.id === id) ?? null;
}

/**
 * Turn anything (a parsed JSON value from storage or the network) into a valid choice. Unknown or malformed fields
 * fall back to the defaults; a palette id that no longer exists falls back to Moon-Pie. Never throws.
 */
export function normalizeChoice(value: unknown): ThemeChoice {
  if (!isRecord(value)) return { ...DEFAULT_THEME, custom: [] };
  const custom: CustomTheme[] = [];
  if (Array.isArray(value.custom)) {
    for (const raw of value.custom.slice(0, MAX_CUSTOM_THEMES * 2)) {
      const c = cleanCustom(raw);
      if (c && !custom.some((x) => x.id === c.id) && custom.length < MAX_CUSTOM_THEMES) custom.push(c);
    }
  }
  let palette = typeof value.palette === 'string' ? value.palette : DEFAULT_PALETTE;
  if (isCustomPaletteId(palette)) {
    if (!custom.some((c) => customPaletteId(c.id) === palette)) palette = DEFAULT_PALETTE;
  } else if (!isBuiltInPalette(palette)) palette = DEFAULT_PALETTE;
  const scale = typeof value.fontScale === 'number' && Number.isFinite(value.fontScale) ? value.fontScale : 100;
  const at = typeof value.updated_at === 'number' && Number.isFinite(value.updated_at) && value.updated_at > 0 ? Math.floor(value.updated_at) : 0;
  return {
    v: THEME_VERSION,
    mode: oneOf<ThemeMode>(value.mode, ['light', 'dark', 'system'], DEFAULT_THEME.mode),
    palette,
    background: oneOf<BackgroundEffects>(value.background, ['full', 'subtle', 'off'], 'full'),
    circuit: oneOf<CircuitTraces>(value.circuit, ['on', 'off'], 'on'),
    motion: oneOf<MotionPref>(value.motion, ['system', 'full', 'reduced'], 'system'),
    density: oneOf<Density>(value.density, ['comfortable', 'compact'], 'comfortable'),
    radius: oneOf<CornerRadius>(value.radius, ['soft', 'round', 'sharp'], 'soft'),
    fontScale: Math.min(FONT_SCALE_MAX, Math.max(FONT_SCALE_MIN, Math.round(scale))),
    custom,
    updated_at: at,
  };
}

/** Parse a stored JSON string into a choice; null when there is nothing usable (so callers can tell "empty"). */
export function parseChoice(json: string | null | undefined): ThemeChoice | null {
  if (!json) return null;
  try {
    const value: unknown = JSON.parse(json);
    return isRecord(value) ? normalizeChoice(value) : null;
  } catch {
    return null;
  }
}

/** A new id that does not collide with the existing custom themes. */
export function newCustomId(existing: readonly CustomTheme[], random: () => number = Math.random): string {
  for (let i = 0; i < 50; i++) {
    const id = Math.floor(random() * 36 ** 6).toString(36).padStart(6, '0');
    if (!existing.some((c) => c.id === id)) return id;
  }
  return `t${existing.length}${Date.now().toString(36)}`.slice(0, 16);
}

/* ---------------- palettes: built-in and custom together ---------------- */

const customCache = new Map<string, PaletteVariants>();

/** Both token sets of a custom theme (memoised on its three colours). */
export function customVariants(c: PaletteInput): PaletteVariants {
  const key = `${c.accent}|${c.accent2 ?? ''}|${c.tint ?? ''}`;
  let v = customCache.get(key);
  if (!v) {
    v = generatePalette({ accent: c.accent, accent2: c.accent2, tint: c.tint });
    if (customCache.size > 64) customCache.clear();
    customCache.set(key, v);
  }
  return v;
}

/** Both token sets of whatever palette a choice names. Falls back to Moon-Pie. */
export function paletteVariants(choice: Pick<ThemeChoice, 'palette' | 'custom'>): PaletteVariants {
  if (isCustomPaletteId(choice.palette)) {
    const c = choice.custom.find((x) => customPaletteId(x.id) === choice.palette);
    if (c) return customVariants(c);
  }
  return builtInVariants(choice.palette) ?? (builtInVariants(DEFAULT_PALETTE) as PaletteVariants);
}

/** Swatches (page, card, accent, second accent, ink) of whatever palette a choice names, without generating a built-in. */
export function paletteSwatches(choice: Pick<ThemeChoice, 'palette' | 'custom'>): PaletteInfo['swatches'] {
  if (isCustomPaletteId(choice.palette)) {
    const c = choice.custom.find((x) => customPaletteId(x.id) === choice.palette);
    if (c) {
      const v = customVariants(c);
      return { dark: swatchesOf(v.dark), light: swatchesOf(v.light) };
    }
  }
  return builtInSwatches(choice.palette) ?? (builtInSwatches(DEFAULT_PALETTE) as PaletteInfo['swatches']);
}

export function customPaletteInfo(c: CustomTheme): PaletteInfo {
  const v = customVariants(c);
  return {
    id: customPaletteId(c.id),
    name: c.name,
    description: 'Custom theme',
    swatches: { dark: swatchesOf(v.dark), light: swatchesOf(v.light) },
    contrast: 'aa',
    custom: true,
  };
}

/** Every palette a person can pick: the built-ins, then the given custom themes. */
export function listPalettes(custom: readonly CustomTheme[] = []): PaletteInfo[] {
  return [...listBuiltInPalettes(), ...custom.map(customPaletteInfo)];
}

/* ---------------- theme files ---------------- */

export const THEME_FILE_KIND = 'moonpie-theme';
export const THEME_FILE_VERSION = 1;
const THEME_FILE_MAX_BYTES = 4096;

/** The exported file: small, versioned, only the inputs of the generator. */
export interface ThemeFile {
  kind: typeof THEME_FILE_KIND;
  version: typeof THEME_FILE_VERSION;
  name: string;
  accent: string;
  accent2?: string;
  tint?: string;
}

/** Serialise a custom theme for download (pretty JSON, trailing newline). */
export function exportTheme(theme: Pick<CustomTheme, 'name' | 'accent' | 'accent2' | 'tint'>): string {
  const file: ThemeFile = { kind: THEME_FILE_KIND, version: THEME_FILE_VERSION, name: cleanName(theme.name), accent: normalizeHex(theme.accent) ?? '#9d8cff' };
  const accent2 = normalizeHex(theme.accent2);
  const tint = normalizeHex(theme.tint);
  if (accent2) file.accent2 = accent2;
  if (tint) file.tint = tint;
  return `${JSON.stringify(file, null, 2)}\n`;
}

/** A safe file name for an exported theme. */
export function themeFileName(name: string): string {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
  return `${slug || 'theme'}.moonpie-theme.json`;
}

export type ImportResult = { ok: true; theme: Omit<CustomTheme, 'id'> } | { ok: false; error: string };

/**
 * Validate the text of an imported theme file. Anything that is not a small JSON object of the right kind and
 * version with valid hex colours is rejected with a plain-words reason; nothing from the file is used except the
 * name (cleaned) and the three colours (normalised), so a hostile file cannot smuggle CSS or markup in.
 */
export function importTheme(text: unknown): ImportResult {
  if (typeof text !== 'string') return { ok: false, error: 'That is not a theme file.' };
  if (text.length > THEME_FILE_MAX_BYTES) return { ok: false, error: 'That file is too large to be a theme.' };
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { ok: false, error: 'That file is not valid JSON.' };
  }
  if (!isRecord(value) || value.kind !== THEME_FILE_KIND) return { ok: false, error: 'That file is not a Moon-Pie theme.' };
  if (value.version !== THEME_FILE_VERSION) return { ok: false, error: 'That theme was made by a newer version of Moon-Pie.' };
  const accent = normalizeHex(value.accent);
  if (!accent) return { ok: false, error: 'The theme has no valid accent colour.' };
  for (const key of ['accent2', 'tint'] as const) {
    if (value[key] !== undefined && value[key] !== null && !normalizeHex(value[key])) return { ok: false, error: `The colour "${key}" in the theme is not valid.` };
  }
  if (value.name !== undefined && typeof value.name !== 'string') return { ok: false, error: 'The theme name is not text.' };
  const theme: Omit<CustomTheme, 'id'> = { name: cleanName(value.name, 'Imported theme'), accent };
  const accent2 = normalizeHex(value.accent2);
  const tint = normalizeHex(value.tint);
  if (accent2) theme.accent2 = accent2;
  if (tint) theme.tint = tint;
  return { ok: true, theme };
}
