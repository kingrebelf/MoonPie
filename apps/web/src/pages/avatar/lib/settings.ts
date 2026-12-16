/**
 * The avatar's settings as the server describes them (`GET /v1/avatars/schema`): groups of fields, each with a
 * type the page draws a control for. Nothing about the settings is hard-coded here except how a type is drawn;
 * a setting the server adds appears by itself.
 */

import { ASCII_PALETTES } from '@moonpie/shared';
import type { AsciiPalette } from '@moonpie/shared';

export type AvatarSettings = Record<string, unknown>;
export type Option = [value: string, label: string];

interface FieldBase {
  key: string;
  label: string;
  default: unknown;
  help?: string;
  /** Shown only while these settings have these values. */
  show?: Record<string, unknown>;
}
export type AvatarField =
  | (FieldBase & { type: 'toggle' })
  | (FieldBase & { type: 'range'; min: number; max: number; step: number; unit?: string })
  | (FieldBase & { type: 'text' | 'textarea'; max?: number; rows?: number; placeholder?: string })
  | (FieldBase & { type: 'select'; options: Option[] })
  | (FieldBase & { type: 'seg'; options: Option[] })
  | (FieldBase & { type: 'chips'; options: Option[] })
  | (FieldBase & { type: 'look' })
  | (FieldBase & { type: 'voice'; optional?: boolean })
  | (FieldBase & { type: 'sample' });
export interface AvatarFieldGroup {
  group: string;
  fields: AvatarField[];
}
export interface AvatarSchemaGroup {
  id: string;
  title: string;
  fields: (AvatarField | AvatarFieldGroup)[];
}
export interface AvatarSchema {
  groups: AvatarSchemaGroup[];
  defaults: AvatarSettings;
}

export const isSubgroup = (f: AvatarField | AvatarFieldGroup): f is AvatarFieldGroup => 'group' in f && Array.isArray((f as AvatarFieldGroup).fields);

export function visible(field: Pick<AvatarField, 'show'>, settings: AvatarSettings): boolean {
  if (!field.show) return true;
  return Object.entries(field.show).every(([key, want]) => settings[key] === want);
}

/** A range value as the legacy page wrote it: whole steps without decimals, others with up to two, then the unit. */
export function formatRange(field: { step: number; unit?: string }, value: unknown): string {
  const n = Number(value);
  if (!Number.isFinite(n)) return '';
  const text = Number.isInteger(field.step) ? n.toFixed(0) : n.toFixed(2).replace(/0$/, '');
  return text + (field.unit ?? '');
}

/**
 * Saved settings from before the ASCII feel existed (no `ascii_detail` key) keep everything but the feel: ASCII became
 * the default on 2026-12-16, so a page that was left on the old default ("natural") switches to it once.
 */
export function adoptAsciiDefault(saved: unknown): unknown {
  if (typeof saved !== 'object' || saved === null || 'ascii_detail' in saved) return saved;
  const old = saved as AvatarSettings;
  return old['feel'] === undefined || old['feel'] === 'natural' ? { ...old, feel: 'ascii' } : saved;
}

/** Saved settings laid over the server's defaults; keys the server no longer knows are dropped. */
export function mergeSettings(defaults: AvatarSettings, saved: unknown): AvatarSettings {
  const out: AvatarSettings = { ...defaults };
  if (typeof saved !== 'object' || saved === null) return out;
  for (const [key, value] of Object.entries(saved as AvatarSettings)) {
    if (key in defaults && typeof value === typeof defaults[key]) out[key] = value;
  }
  return out;
}

/** The picture "feel" filters of the legacy page. */
export const FEEL_FILTERS: Record<string, string> = {
  ascii: '',
  natural: '',
  warm: 'sepia(.22) saturate(1.15) hue-rotate(-8deg)',
  cool: 'saturate(.95) hue-rotate(14deg) brightness(1.03)',
  film: 'contrast(1.08) saturate(.82) sepia(.12)',
  noir: 'grayscale(1) contrast(1.25)',
  neon: 'saturate(1.7) contrast(1.12) hue-rotate(-14deg)',
  retro: 'sepia(.35) contrast(1.2) saturate(.8)',
  dream: 'blur(.6px) brightness(1.08) saturate(1.2)',
};

const num = (v: unknown, d: number): number => (typeof v === 'number' && Number.isFinite(v) ? v : d);

/** CSS for the picture from the Look settings (feel, brightness, contrast, colour, zoom, shift, mirror). */
/** The ASCII feel: the face redrawn live as photorealistic ASCII art (@moonpie/ui/ascii). Null for the other feels. */
export interface AsciiLook {
  palette: AsciiPalette;
  columns: number;
}

export function pictureStyle(s: AvatarSettings): { filter: string; transform: string; vignette: number; scanlines: boolean; ascii: AsciiLook | null } {
  const zoom = num(s['zoom'], 100) / 100;
  const palette = String(s['ascii_palette'] ?? 'cyan');
  const filter = `${FEEL_FILTERS[String(s['feel'] ?? 'natural')] ?? ''} brightness(${num(s['brightness'], 100)}%) contrast(${num(s['contrast'], 100)}%) saturate(${num(s['saturation'], 100)}%)`.trim();
  return {
    filter,
    transform: `translateY(${-num(s['shift_y'], 0)}%) scale(${(s['mirror'] === true ? -1 : 1) * zoom}, ${zoom})`,
    vignette: num(s['vignette'], 0) / 100,
    scanlines: s['feel'] === 'retro',
    ascii: s['feel'] === 'ascii' ? { palette: (ASCII_PALETTES as readonly string[]).includes(palette) ? (palette as AsciiPalette) : 'cyan', columns: num(s['ascii_detail'], 120) } : null,
  };
}

/** The timings of `J done` as short labels, in the order they happened. */
export function timingParts(t: Partial<Record<string, number>> | undefined): { key: string; label: string; seconds: number }[] {
  if (!t) return [];
  const names: [string, string][] = [['heard', 'heard'], ['looked', 'looked'], ['thought', 'thought'], ['voiced', 'voice'], ['seen', 'face']];
  return names.flatMap(([key, label]) => (typeof t[key] === 'number' && (t[key] as number) > 0 ? [{ key, label, seconds: t[key] as number }] : []));
}

export function newSessionId(): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return `s${Array.from(bytes, (b) => b.toString(36).padStart(2, '0')).join('').slice(0, 14)}`;
}
