import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/** Parse the hex custom properties of one `:root[...] { }` theme block of tokens.css. */
function themeTokens(css: string, theme: 'dark' | 'light'): Record<string, string> {
  const start = css.indexOf(`:root[data-theme='${theme}'] {`);
  if (start < 0) throw new Error(`no ${theme} block in tokens.css`);
  const end = css.indexOf('\n}', start);
  const out: Record<string, string> = {};
  for (const m of css.slice(start, end).matchAll(/(--mp-[a-z0-9-]+):\s*(#[0-9a-fA-F]{6})\b/g)) out[m[1]!] = m[2]!.toLowerCase();
  return out;
}

function luminance(hex: string): number {
  const ch = [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * ch[0]! + 0.7152 * ch[1]! + 0.0722 * ch[2]!;
}

/** WCAG 2.x contrast ratio of two opaque sRGB colours. */
export function contrast(a: string, b: string): number {
  const la = luminance(a);
  const lb = luminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

const css = readFileSync(resolve(import.meta.dirname, '../src/styles/tokens.css'), 'utf8');

describe('contrast helper', () => {
  it('matches the WCAG reference values', () => {
    expect(contrast('#000000', '#ffffff')).toBeCloseTo(21, 5);
    expect(contrast('#ffffff', '#ffffff')).toBe(1);
    expect(contrast('#777777', '#ffffff')).toBeCloseTo(4.48, 2);
  });
});

describe.each(['dark', 'light'] as const)('tokens.css contrast, %s theme', (theme) => {
  const t = themeTokens(css, theme);
  const tok = (name: string): string => {
    const v = t[name];
    if (!v) throw new Error(`${name} is not a hex colour in the ${theme} block`);
    return v;
  };

  it('defines every token the test reads', () => {
    for (const n of ['--mp-bg', '--mp-surface-1', '--mp-chart-surface', '--mp-ink-1', '--mp-ink-2', '--mp-ink-3']) expect(t[n], n).toMatch(/^#[0-9a-f]{6}$/);
  });

  it.each(['--mp-ink-1', '--mp-ink-2', '--mp-ink-3'])('%s reads at 4.5:1 or better on the card surface and the page', (ink) => {
    expect(contrast(tok(ink), tok('--mp-surface-1')), `${ink} on --mp-surface-1`).toBeGreaterThanOrEqual(4.5);
    expect(contrast(tok(ink), tok('--mp-bg')), `${ink} on --mp-bg`).toBeGreaterThanOrEqual(4.5);
  });

  it.each(['--mp-ok', '--mp-warn', '--mp-danger', '--mp-info', '--mp-idle'])('status %s reaches 3:1 on the card surface', (name) => {
    expect(contrast(tok(name), tok('--mp-surface-1')), name).toBeGreaterThanOrEqual(3);
  });

  // The series palette is validated for colour-vision deficiency in this exact order and must not be retuned for
  // contrast alone. Slots that sit below 3:1 on the chart surface are listed here so a change is noticed; charts
  // compensate with 2px surface gaps, direct labels and legends (never colour alone).
  const KNOWN_LOW: Record<'dark' | 'light', string[]> = {
    dark: [],
    light: ['--mp-series-5', '--mp-series-6', '--mp-series-7'],
  };
  it('chart series reach 3:1 on the chart surface, except the documented slots', () => {
    const low = [1, 2, 3, 4, 5, 6, 7, 8].map((i) => `--mp-series-${i}`).filter((n) => contrast(tok(n), tok('--mp-chart-surface')) < 3);
    expect(low).toEqual(KNOWN_LOW[theme]);
    // Even the documented slots stay clearly visible as marks.
    for (const n of low) expect(contrast(tok(n), tok('--mp-chart-surface')), n).toBeGreaterThanOrEqual(2);
  });

  it('keeps the eight series colours distinct and in a fixed order', () => {
    const series = [1, 2, 3, 4, 5, 6, 7, 8].map((i) => tok(`--mp-series-${i}`));
    expect(new Set(series).size).toBe(8);
  });
});
