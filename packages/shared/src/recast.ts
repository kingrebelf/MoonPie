/**
 * Recast (docs/RECAST.md): a video with a person in it, made again with a different-looking character who moves the
 * same way, and optionally speaks in another voice. Shared by the server (generators/recast.ts) and the web form.
 */

export const RECAST_FPS = 16;
/** One model pass: at most 81 frames (5 s), at least 17, always 4k+1 (the video model's temporal stride). */
export const RECAST_PIECE = { max_frames: 81, min_frames: 17 } as const;
export const RECAST_BACKGROUNDS = ['keep', 'new'] as const;
export type RecastBackground = (typeof RECAST_BACKGROUNDS)[number];
export const RECAST_AUDIO = ['keep', 'none'] as const;
export type RecastAudio = (typeof RECAST_AUDIO)[number];
export const RECAST_ENGINES = ['vace', 'animate'] as const;
export type RecastEngine = (typeof RECAST_ENGINES)[number];
export const RECAST_LIMITS = {
  /** Reference pictures of the new character. */
  references: 4,
  /** Largest source video upload, MiB. */
  upload_mb: 300,
  /** Shortest source, seconds. */
  min_seconds: 1,
  prompt: 2000,
} as const;
/** The IPTC digital source type of a picture or video made by a trained model. */
export const AI_SOURCE_TYPE = 'http://cv.iptc.org/newscodes/digitalsourcetype/trainedAlgorithmicMedia';
/** What the person asking must confirm (the same promise the avatar studio asks for). */
export const RECAST_CONSENT_TEXT = 'Everyone real who appears in the video or in the reference pictures is me, or agreed to have this video made.';

export interface RecastPiece {
  /** Index of the piece's first frame in the source (16 fps). */
  start: number;
  frames: number;
  /** How many of its first frames are the last frames of the piece before it (kept, then dropped when joining). */
  carry: number;
}

export interface RecastPlan {
  /** Frames of the source, and of the result. */
  total: number;
  /** Frames the pieces cover: `total`, or a few more (the last source frame repeated) so the last piece is 4k+1. */
  padded: number;
  pieces: RecastPiece[];
}

/** The next piece length that the model takes: 4k+1, at least 17. */
export function recastFrames(frames: number): number {
  return Math.max(RECAST_PIECE.min_frames, Math.ceil((Math.max(1, frames) - 1) / 4) * 4 + 1);
}

/**
 * Cut `total` source frames into pieces of at most 81 frames. Every piece after the first starts `overlap` frames
 * before the end of the previous one and keeps those frames as given, so the take continues without a jump.
 */
export function planRecastPieces(total: number, overlap = 5, max: number = RECAST_PIECE.max_frames): RecastPlan {
  const frames = Math.max(1, Math.floor(total));
  const carry = Math.max(1, Math.min(16, Math.floor(overlap)));
  if (frames <= max) {
    const only = recastFrames(frames);
    return { total: frames, padded: only, pieces: [{ start: 0, frames: only, carry: 0 }] };
  }
  const pieces: RecastPiece[] = [{ start: 0, frames: max, carry: 0 }];
  let end = max;
  while (end < frames) {
    const length = Math.min(max, recastFrames(frames - end + carry));
    pieces.push({ start: end - carry, frames: length, carry });
    end = end - carry + length;
  }
  return { total: frames, padded: Math.max(frames, end), pieces };
}

/** Where a recast is (`recast` of its job view). */
export interface RecastProgress {
  stage: 'waiting' | 'reading' | 'movement' | 'video' | 'voice' | 'finishing' | 'done';
  /** Pieces finished / in all (0 until the source has been read). */
  piece: number;
  pieces: number;
  seconds: number;
  frames: number;
  voice: string | null;
  engine: RecastEngine;
}

/** `GET /v1/videos/recast`: what the form needs to know before anything is uploaded. */
export interface RecastInfo {
  enabled: boolean;
  /** Enabled, and the models it needs are installed. */
  available: boolean;
  /** Pool models that are missing (`video`, `cutout`...). */
  missing: string[];
  engine: RecastEngine;
  max_seconds: number;
  overlap_frames: number;
  /** The voice can be changed (the voice-swap model is installed). */
  voice_swap: boolean;
  limits: typeof RECAST_LIMITS;
  backgrounds: readonly RecastBackground[];
  consent_required: true;
}

/** A rough time for the form: seconds of GPU work for `seconds` of video (measured step times of the video worker). */
export function recastEstimateS(seconds: number, opts: { quality: 'fast' | 'quality'; resolution: '480p' | '720p'; gpus: 1 | 2 | 4; overlap?: number; voice?: boolean }): number {
  const plan = planRecastPieces(Math.round(seconds * RECAST_FPS), opts.overlap ?? 5);
  const steps = opts.quality === 'fast' ? 4 : 8;
  // One step of 81 frames at 480p: ~100 s on one V100, ~70 s on the pair; four GPUs are not measured yet (guess ~45 s).
  const step = (opts.gpus === 1 ? 100 : opts.gpus === 2 ? 70 : 45) * (opts.resolution === '720p' ? 5.5 : 1);
  const perPiece = (frames: number): number => (steps * step + 90) * (frames / RECAST_PIECE.max_frames);
  const video = plan.pieces.reduce((sum, piece) => sum + perPiece(piece.frames), 0);
  return Math.round(60 + plan.padded * 0.35 + video + (opts.voice ? 30 + seconds * 2 : 0));
}

/** The body of `POST /v1/videos/recast` (JSON with base64 / data: URLs, or multipart with file parts). */
export interface RecastRequest {
  video: string;
  references?: string[];
  /** An avatar profile of yours instead of (or with) pictures: its portrait is the first reference. */
  avatar_profile?: string | null;
  prompt?: string;
  negative_prompt?: string;
  background?: RecastBackground;
  resolution?: '480p' | '720p';
  quality?: 'fast' | 'quality';
  seed?: number | null;
  mask_grow?: number;
  /** keep = the original sound; none = silent. Ignored when `voice` is set. */
  audio?: RecastAudio;
  /** A cloned voice of your library: the dialogue is spoken in it, the background sound stays. */
  voice?: string | null;
  voice_similarity?: number;
  voice_pitch?: 'auto' | number;
  consent: true;
  name?: string;
}
