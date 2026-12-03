/**
 * "Extend this clip" and "join clips" of the Video studio (docs/VIDEO-EXTEND.md).
 *
 * A continuation is an ordinary video job that starts where another one ended: either from its last frame (one
 * keyframe at frame 0), or, for a smoother hand-over, from its last few frames (several keyframes at frames 0..n-1,
 * which the model keeps as they are and continues from). Continuations point back at their clip (`parent_id`) and
 * carry `params.extend`, so a gallery can draw a run of clips as one sequence. Joining glues finished clips into one
 * new video on the server (ffmpeg), dropping the frames a continuation repeats from the clip before it.
 */
import type { JobView } from './generators.js';

/** `last_frame`: start from the final frame only. `smooth`: keep the final `overlap` frames as the opening frames. */
export const VIDEO_EXTEND_MODES = ['last_frame', 'smooth'] as const;
export type VideoExtendMode = (typeof VIDEO_EXTEND_MODES)[number];

/** Frames a smooth continuation keeps: 2 to 5 (the video worker takes at most 5 keyframes). Default 4. */
export const VIDEO_EXTEND_OVERLAP = { min: 2, max: 5, default: 4 } as const;
/** Clips one join takes. */
export const VIDEO_JOIN_LIMITS = { min: 2, max: 12 } as const;

/** `POST /v1/jobs/{id}/extend`. Every field is optional: what is left out is taken from the clip being extended. */
export interface VideoExtendRequest {
  mode?: VideoExtendMode;
  /** Smooth mode: how many trailing frames to keep (2 to 5). */
  overlap?: number;
  /** What happens next. Default: the prompt of the clip being extended. */
  prompt?: string;
  negative_prompt?: string;
  /** 1 to 5. Default: the length of the clip being extended. */
  seconds?: number;
  quality?: 'fast' | 'quality';
  steps?: number | null;
  guidance?: number;
  conditioning_scale?: number;
  seed?: number | null;
  variations?: number;
  name?: string | null;
}

/** `params.extend` of a continuation. */
export interface VideoExtendInfo {
  /** The clip this one continues (also its `parent_id`). */
  of: string;
  mode: VideoExtendMode;
  /** Frames at the start of this clip that repeat the end of `of` (1 for `last_frame`). */
  overlap: number;
  /** The first clip of the run. */
  sequence_id: string;
  /** 0 for the first clip, 1 for its continuation, and so on. */
  index: number;
}

/** `POST /v1/videos/join`. */
export interface VideoJoinRequest {
  /** Finished clips in playing order, 2 to 12. */
  ids: string[];
  name?: string | null;
  /** Drop the frames a continuation repeats from the clip right before it (default true). */
  trim_overlap?: boolean;
}

/** `params.joined` of a joined video. */
export interface VideoJoinInfo {
  ids: string[];
  /** Frames dropped from the start of each clip (same order as `ids`). */
  trimmed: number[];
}

/** `GET /v1/jobs/{id}/sequence`: the clips of the run this clip belongs to that the caller may see, in order. */
export interface VideoSequence {
  object: 'video.sequence';
  sequence_id: string;
  /** The chain from the first clip to the one asked about, then the continuations of that one (newest first). */
  chain: string[];
  clips: (JobView & { extend: VideoExtendInfo | null })[];
}

/** The extend info of a job object, or null when it is not a continuation. */
export function extendInfoOf(params: Record<string, unknown> | undefined | null): VideoExtendInfo | null {
  const raw = params?.['extend'];
  if (!raw || typeof raw !== 'object') return null;
  const value = raw as Partial<VideoExtendInfo>;
  if (typeof value.of !== 'string' || typeof value.sequence_id !== 'string') return null;
  return {
    of: value.of,
    mode: value.mode === 'smooth' ? 'smooth' : 'last_frame',
    overlap: typeof value.overlap === 'number' ? value.overlap : 1,
    sequence_id: value.sequence_id,
    index: typeof value.index === 'number' ? value.index : 1,
  };
}

/** Frames of a new clip of `seconds` (the worker's rule: 4k+1, 17..81, 16 fps). Halves round to even, as in Python. */
export function videoFramesFor(seconds: number): number {
  const x = (seconds * 16) / 4;
  const floor = Math.floor(x);
  const diff = x - floor;
  const rounded = diff < 0.5 ? floor : diff > 0.5 ? floor + 1 : floor % 2 === 0 ? floor : floor + 1;
  return Math.max(17, Math.min(81, rounded * 4 + 1));
}
