/** UI-23: the microphone level does not go through React state; the clock moves at most 4 times a second. */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ELAPSED_STEP_S, createLevelSource, throttledElapsed, LevelMeter } from '@moonpie/ui/studio';

describe('recorder updates', () => {
  it('passes the level to subscribers only, and only when it changes', () => {
    const source = createLevelSource();
    const seen: number[] = [];
    const off = source.subscribe((l) => seen.push(l));
    source.set(0.5);
    source.set(0.5);
    source.set(0.95);
    off();
    source.set(0.1);
    expect(seen).toEqual([0.5, 0.95]);
    expect(source.get()).toBe(0.1);
  });

  it('lets about one elapsed value per quarter second into React state', () => {
    let shown = 0;
    let updates = 0;
    // Sixty frames over one second.
    for (let i = 1; i <= 60; i += 1) {
      const next = throttledElapsed(shown, i / 60);
      if (next !== null) {
        shown = next;
        updates += 1;
      }
    }
    expect(updates).toBeLessThanOrEqual(Math.ceil(1 / ELAPSED_STEP_S));
    expect(throttledElapsed(5, 0)).toBe(0);
  });

  it('draws the meter from the source', () => {
    const source = createLevelSource();
    source.set(0.5);
    const html = renderToStaticMarkup(createElement(LevelMeter, { source }));
    expect(html).toContain('aria-valuenow="50"');
    expect(html).toContain('is-good');
  });
});
