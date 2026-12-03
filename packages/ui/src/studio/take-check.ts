/**
 * A local check of a recorded take before it is sent (UI-F07): too quiet, clipping, or silent. Measured from the
 * same time-domain frames the level meter reads (bytes, 128 = silence), so it costs nothing extra. The server still
 * runs its own checks after upload; this one only saves a round trip for an obviously bad take.
 */

export interface TakeStats {
  frames: number;
  samples: number;
  /** Samples at the rail (0 or 255 in byte data, i.e. at or past full scale). */
  clipped: number;
  /** Frames with at least one clipped sample. */
  clippedFrames: number;
  /** Highest |sample|, 0..1. */
  peak: number;
  /** Sum of the frames' RMS values that had sound in them (above -45 dBFS), and how many. */
  activeRms: number;
  activeFrames: number;
}

export const createTakeStats = (): TakeStats => ({ frames: 0, samples: 0, clipped: 0, clippedFrames: 0, peak: 0, activeRms: 0, activeFrames: 0 });

const ACTIVE_RMS = 10 ** (-45 / 20);

/** Add one analyser frame (`getByteTimeDomainData`). */
export function addFrame(s: TakeStats, frame: ArrayLike<number>): void {
  let sum = 0;
  let clipped = 0;
  let peak = s.peak;
  for (let i = 0; i < frame.length; i += 1) {
    const b = frame[i] ?? 128;
    if (b <= 0 || b >= 255) clipped += 1;
    const v = Math.abs((b - 128) / 128);
    if (v > peak) peak = v;
    sum += v * v;
  }
  const rms = Math.sqrt(sum / Math.max(1, frame.length));
  s.frames += 1;
  s.samples += frame.length;
  s.clipped += clipped;
  if (clipped > 0) s.clippedFrames += 1;
  s.peak = Math.min(1, peak);
  if (rms >= ACTIVE_RMS) {
    s.activeRms += rms;
    s.activeFrames += 1;
  }
}

export type TakeVerdict = 'ok' | 'quiet' | 'clipping' | 'silent' | 'unknown';

export interface TakeCheck {
  verdict: TakeVerdict;
  /** Peak level in dBFS (-Infinity for silence). */
  peakDb: number;
  /** Mean level of the parts with sound, dBFS. */
  levelDb: number;
  /** Share of samples at full scale, 0..1. */
  clippedShare: number;
  /** One sentence for the person; empty when the take is fine. */
  message: string;
}

/** Frames (about 40 ms each) needed before the check says anything. */
export const MIN_FRAMES = 6;

const db = (v: number): number => (v > 0 ? 20 * Math.log10(v) : -Infinity);

/** Clipping: more than 0.05 % of the samples at the rail, or clipped in 3 or more frames. */
export const CLIP_SHARE = 0.0005;
export const CLIP_FRAMES = 3;
/** Silent: nothing louder than -50 dBFS. Quiet: the parts with sound average under -38 dBFS, or the peak stays under -24 dBFS. */
export const SILENT_DB = -50;
export const QUIET_LEVEL_DB = -38;
export const QUIET_PEAK_DB = -24;

export function checkTake(s: TakeStats): TakeCheck {
  // Too little measured to judge (a take under a quarter of a second, or a page that could not sample).
  if (s.frames < MIN_FRAMES) return { verdict: 'unknown', peakDb: -Infinity, levelDb: -Infinity, clippedShare: 0, message: '' };
  const peakDb = db(s.peak);
  const levelDb = s.activeFrames ? db(s.activeRms / s.activeFrames) : -Infinity;
  const clippedShare = s.samples ? s.clipped / s.samples : 0;
  const base = { peakDb, levelDb, clippedShare };
  if (peakDb < SILENT_DB) return { ...base, verdict: 'silent', message: 'Almost nothing was heard. Check that the right microphone is picked and not muted.' };
  if (clippedShare > CLIP_SHARE || s.clippedFrames >= CLIP_FRAMES) return { ...base, verdict: 'clipping', message: 'The take clips (too loud, distorted). Move back from the microphone or turn its input level down, then record again.' };
  if (levelDb < QUIET_LEVEL_DB || peakDb < QUIET_PEAK_DB) return { ...base, verdict: 'quiet', message: 'The take is very quiet. Move closer to the microphone or turn its input level up.' };
  return { ...base, verdict: 'ok', message: '' };
}
