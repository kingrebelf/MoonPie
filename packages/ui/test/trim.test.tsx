import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  TRIM_LIMITS, TrimEditor, clampTrim, describeTrim, envelopeAt, formatGain, formatTrimTime, initialTrim, isUntouched, keptLength, moveHandle,
  outputTimeAt, playSegments, sourceTimeAt, trimRequest, type TrimSettings,
} from '../src/media';

const T = (over: Partial<TrimSettings> = {}): TrimSettings => ({ ...initialTrim(10), ...over });

describe('trim model', () => {
  it('starts with the whole sound and nothing changed', () => {
    expect(initialTrim(10)).toEqual({ mode: 'keep', start: 0, end: 10, fadeIn: 0, fadeOut: 0, gainDb: 0 });
    expect(isUntouched(initialTrim(10), 10)).toBe(true);
    expect(isUntouched(T({ gainDb: -3 }), 10)).toBe(false);
    expect(isUntouched(T({ start: 1 }), 10)).toBe(false);
  });

  it('keeps the handles inside the sound, in order, and a minimum apart', () => {
    expect(clampTrim(T({ start: -2, end: 12 }), 10)).toMatchObject({ start: 0, end: 10 });
    expect(clampTrim(T({ start: 7, end: 3 }), 10)).toMatchObject({ start: 3, end: 7 });
    const tight = clampTrim(T({ start: 5, end: 5 }), 10);
    expect(tight.end - tight.start).toBeCloseTo(TRIM_LIMITS.minLength);
    expect(moveHandle(T({ start: 2, end: 4 }), 'start', 9, 10).start).toBeCloseTo(4 - TRIM_LIMITS.minLength);
    expect(moveHandle(T({ start: 2, end: 4 }), 'end', 1, 10).end).toBeCloseTo(2 + TRIM_LIMITS.minLength);
  });

  it('removing never takes everything', () => {
    const c = clampTrim(T({ mode: 'remove', start: 0, end: 10 }), 10);
    expect(keptLength(c, 10)).toBeGreaterThanOrEqual(TRIM_LIMITS.minLength - 1e-9);
  });

  it('fits the fades into the new clip and the gain into its range', () => {
    const c = clampTrim(T({ start: 2, end: 3, fadeIn: 0.8, fadeOut: 0.8, gainDb: 45 }), 10);
    expect(c.fadeIn).toBe(0.8);
    expect(c.fadeIn + c.fadeOut).toBeLessThanOrEqual(1 + 1e-9);
    expect(c.gainDb).toBe(30);
    expect(clampTrim(T({ fadeIn: 50 }), 30).fadeIn).toBe(10);
  });

  it('lengths, segments and time mapping for keep and remove', () => {
    const keep = T({ start: 2, end: 5 });
    expect(keptLength(keep, 10)).toBe(3);
    expect(playSegments(keep, 10)).toEqual([[2, 5]]);
    expect(sourceTimeAt(keep, 1)).toBe(3);
    expect(outputTimeAt(keep, 1)).toBeNull();
    expect(outputTimeAt(keep, 4)).toBe(2);
    const cut = T({ mode: 'remove', start: 2, end: 5 });
    expect(keptLength(cut, 10)).toBe(7);
    expect(playSegments(cut, 10)).toEqual([[0, 2], [5, 10]]);
    expect(sourceTimeAt(cut, 1)).toBe(1);
    expect(sourceTimeAt(cut, 3)).toBe(6);
    expect(outputTimeAt(cut, 3)).toBeNull();
    expect(outputTimeAt(cut, 6)).toBe(3);
    expect(playSegments(T({ mode: 'remove', start: 0, end: 5 }), 10)).toEqual([[5, 10]]);
  });

  it('the envelope is the gain times linear fades, as the worker applies them', () => {
    const t = T({ fadeIn: 1, fadeOut: 2, gainDb: -6 });
    const g = 10 ** (-6 / 20);
    expect(envelopeAt(t, 10, 0)).toBe(0);
    expect(envelopeAt(t, 10, 0.5)).toBeCloseTo(0.5 * g);
    expect(envelopeAt(t, 10, 5)).toBeCloseTo(g);
    expect(envelopeAt(t, 10, 9)).toBeCloseTo(0.5 * g);
    expect(envelopeAt(t, 10, 10)).toBe(0);
  });

  it('builds the clip request, rounded, with the anti-click fade and an optional name', () => {
    expect(trimRequest(T({ start: 1.23456, end: 4.56789, fadeIn: 0.25, gainDb: 3.04 }), 10, '  Door slam  ')).toEqual({
      mode: 'keep', start: 1.235, end: 4.568, fade_in: 0.25, fade_out: 0.01, gain_db: 3, name: 'Door slam',
    });
    expect(trimRequest(T({ mode: 'remove', start: 2, end: 3, fadeOut: 0.5 }), 10)).toEqual({ mode: 'remove', start: 2, end: 3, fade_in: 0, fade_out: 0.5, gain_db: 0 });
    expect(trimRequest(T(), 10, 'n'.repeat(100)).name).toHaveLength(80);
  });

  it('formats times, gains and the summary in plain words', () => {
    expect(formatTrimTime(62.346)).toBe('1:02.35');
    expect(formatTrimTime(-1)).toBe('0:00.00');
    expect(formatGain(0)).toBe('0 dB');
    expect(formatGain(3.5)).toBe('+3.5 dB');
    expect(formatGain(-6)).toBe('−6 dB');
    expect(describeTrim(T({ start: 2, end: 3.5, fadeIn: 0.3, gainDb: -6 }), 10)).toBe('New clip 1.50 s · fade in 0.30 s · −6 dB');
    expect(describeTrim(T({ mode: 'remove', start: 2, end: 3 }), 10)).toBe('New clip 9.00 s · 1.00 s cut out');
  });
});

describe('TrimEditor', () => {
  const html = renderToStaticMarkup(<TrimEditor src="/a.wav" peaks={[0.1, 0.5, 1, 0.4]} duration={8} noun="song" onSave={() => undefined} onClose={() => undefined} />);
  it('draws the waveform with two labelled handles and the controls', () => {
    expect(html).toContain('data-testid="trim-editor"');
    expect(html).toContain('aria-label="Selection start"');
    expect(html).toContain('aria-label="Selection end"');
    expect(html).toContain('aria-valuetext="0:08.00"');
    expect(html).toContain('Keep selection');
    expect(html).toContain('Cut it out');
    for (const label of ['Fade in', 'Fade out', 'Volume', 'Preview', 'Save as new clip', 'Reset']) expect(html).toContain(label);
    expect(html).toContain('aria-label="Close the editor"');
    expect(html).toContain('New clip 8.00 s');
  });
  it('cannot save an unchanged copy', () => {
    const save = /<button[^>]*title="Move a handle, add a fade or change the volume first"[^>]*>/.exec(html)?.[0] ?? '';
    expect(save).toContain('disabled');
  });
});
