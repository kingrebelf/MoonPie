/**
 * Small rules of the Studio sound form (web and desktop), kept apart so they can be tested without React.
 *
 * - Each engine has its own length cap (`SOUND_ENGINES.max_seconds` of the server): MOSS 30 s, Stable Audio 3 47 s.
 * - MOSS denoises a fixed window (`window_seconds`, 2 to 30 s, default 30) and then cuts the sound to `seconds`. A
 *   shorter window is faster, but it must be at least as long as the sound, or the job fails.
 */
import type { SoundEngineId } from './generators.js';

export const SOUND_ENGINE_MAX_SECONDS: Record<SoundEngineId, number> = { moss: 30, sa3: 47 };

/** MOSS window limits (`window_seconds` of `POST /v1/sounds`). `SOUND_WINDOW_AUTO` is what the server uses when it is null. */
export const SOUND_WINDOW_MIN = 2;
export const SOUND_WINDOW_AUTO = 30;

/** The length, kept inside the chosen engine's range (a 40 s Stable Audio take becomes 30 s when switching to MOSS). */
export function clampSoundSeconds(seconds: number, engine: SoundEngineId): number {
  return Math.min(Math.max(0.5, seconds), SOUND_ENGINE_MAX_SECONDS[engine]);
}

/** The shortest window a sound of `seconds` allows (whole seconds, at least 2). */
export function soundWindowFloor(seconds: number): number {
  return Math.min(SOUND_WINDOW_AUTO, Math.max(SOUND_WINDOW_MIN, Math.ceil(seconds - 1e-9)));
}

/** The window kept valid for `seconds`: never shorter than the sound, never longer than 30 s. */
export function fitSoundWindow(window: number, seconds: number): number {
  return Math.min(SOUND_WINDOW_AUTO, Math.max(soundWindowFloor(seconds), Math.round(window)));
}

/** What the request carries: nothing for the automatic (30 s) window, and nothing for Stable Audio, which ignores it. */
export function soundWindowField(engine: SoundEngineId, window: number, seconds: number): { window_seconds?: number } {
  if (engine !== 'moss') return {};
  const w = fitSoundWindow(window, seconds);
  return w >= SOUND_WINDOW_AUTO ? {} : { window_seconds: w };
}

/** Rough speed-up of a shorter window, for the label ("about 2.5x faster"). The work grows about linearly with it. */
export function soundWindowSpeedup(window: number): number {
  return Math.round((SOUND_WINDOW_AUTO / Math.max(SOUND_WINDOW_MIN, window)) * 10) / 10;
}

export function soundWindowLabel(window: number): string {
  if (window >= SOUND_WINDOW_AUTO) return 'Auto (30 s)';
  const x = soundWindowSpeedup(window);
  return x >= 1.2 ? `${window} s · about ${x}× faster` : `${window} s`;
}
