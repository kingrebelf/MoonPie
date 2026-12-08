import { describe, expect, it } from 'vitest';
import { modelContextWindow, noteServerContext, serverContextChanged } from '../src/shared/model-context';
import type { ModelPrefs } from '../src/shared/types';

describe('model context window', () => {
  it('uses a value set by hand, then the server\'s, then the default', () => {
    expect(modelContextWindow({ contextWindow: 16384, serverContextWindow: 131072 }, 32768)).toBe(16384);
    expect(modelContextWindow({ serverContextWindow: 131072 }, 32768)).toBe(131072);
    expect(modelContextWindow(undefined, 32768)).toBe(32768);
  });

  it('follows the server when its context changes', () => {
    const prefs: ModelPrefs = {};
    expect(serverContextChanged(prefs, 32768)).toBe(true);
    noteServerContext(prefs, 32768);
    expect(serverContextChanged(prefs, 32768)).toBe(false);
    expect(serverContextChanged(prefs, null)).toBe(false);
    expect(serverContextChanged(prefs, 131072)).toBe(true);
    noteServerContext(prefs, 131072);
    expect(modelContextWindow(prefs, 32768)).toBe(131072);
  });

  it('moves a context older versions learned from the server out of the way, and keeps one set by hand later', () => {
    // Before serverContextWindow existed, the server's first answer (32k) was stored as contextWindow and never refreshed.
    const old: ModelPrefs = { contextWindow: 32768, vision: true };
    noteServerContext(old, 131072);
    expect(old).toEqual({ serverContextWindow: 131072, vision: true });
    // Set by hand after the upgrade: it wins and survives later server changes.
    old.contextWindow = 65536;
    noteServerContext(old, 262144);
    expect(modelContextWindow(old, 32768)).toBe(65536);
  });
});
