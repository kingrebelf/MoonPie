import type { ModelPrefs } from './types.js';

/**
 * The context window the desktop uses for a model: a value set by hand in Settings, else what the server last
 * reported (its `ctx_per_slot`), else the global default.
 */
export function modelContextWindow(prefs: ModelPrefs | undefined, fallback: number): number {
  return prefs?.contextWindow ?? prefs?.serverContextWindow ?? fallback;
}

/** Does the server report a context the stored prefs do not have yet? */
export function serverContextChanged(prefs: ModelPrefs | undefined, reported: number | null): boolean {
  return Boolean(reported) && prefs?.serverContextWindow !== reported;
}

/**
 * Record the server's context in `prefs` (mutates). Versions before `serverContextWindow` existed stored what the
 * server said in `contextWindow` itself and never refreshed it, so a model whose context was raised on the server
 * stayed at its first value (32k) for good. On the first report after the upgrade, such a value is taken for a
 * server value and moved out of the way, so the server's current context applies.
 */
export function noteServerContext(prefs: ModelPrefs, reported: number): void {
  if (prefs.serverContextWindow === undefined && prefs.contextWindow !== undefined) delete prefs.contextWindow;
  prefs.serverContextWindow = reported;
}
