/*
 * Accent tones of the visual kit. Each name is a theme token, so every tone follows the palette and the light theme.
 * Components take `tone` and set `--_tone` (see visual.css); a raw CSS colour is also accepted for one-offs such as
 * the fixed kind hues of `kindMeta`.
 */
import type { CSSProperties } from 'react';

export const ACCENT_TONES = {
  violet: 'var(--mp-violet)',
  gold: 'var(--mp-gold)',
  mint: 'var(--mp-aurora-1)',
  ice: 'var(--mp-aurora-2)',
  orchid: 'var(--mp-aurora-3)',
  rose: 'var(--mp-rose)',
  ok: 'var(--mp-ok)',
  warn: 'var(--mp-warn)',
  danger: 'var(--mp-danger)',
  info: 'var(--mp-info)',
  neutral: 'var(--mp-ink-3)',
  brand: 'var(--mp-accent)',
} as const;

export type AccentTone = keyof typeof ACCENT_TONES;

/** A named tone, or any CSS colour (`var(--x)`, a kind hue). */
export type ToneValue = AccentTone | (string & {});

export const accentToneNames = /*#__PURE__*/ Object.keys(ACCENT_TONES) as AccentTone[];

export function isAccentTone(tone: string): tone is AccentTone {
  return Object.hasOwn(ACCENT_TONES, tone);
}

/** The CSS colour of a tone. */
export function toneColor(tone: ToneValue): string {
  return isAccentTone(tone) ? ACCENT_TONES[tone] : tone;
}

/** Inline style that sets `--_tone` for the kit's CSS. */
export function toneStyle(tone: ToneValue, style?: CSSProperties): CSSProperties {
  return { ...style, ['--_tone' as string]: toneColor(tone) } as CSSProperties;
}

/** Map the core `Tone` of Badge / StatusPill onto an accent tone. */
export function fromStatusTone(tone: 'neutral' | 'ok' | 'warn' | 'danger' | 'info' | 'accent' | 'gold'): AccentTone {
  return tone === 'accent' ? 'violet' : tone;
}
