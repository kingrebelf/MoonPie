/**
 * Foley ("Add sound" on a video, docs/FOLEY.md) and Lyric Video ("Make video" on a song, docs/LYRIC-VIDEO.md).
 * Server: `generators/foley.ts` and `generators/lyric-video.ts`. Both make a new video next to their source.
 */
import type { FoleyOptions, FoleyProposal, FoleyRequest, JobCreated, LyricVideoOptions, LyricVideoRequest } from '@moonpie/shared';
import { get, path, post } from './core';
import type { CallOptions } from './core';

export const FOLEY_ROUTES = {
  options: '/v1/jobs/:id/foley',
  cues: '/v1/jobs/:id/foley/cues',
} as const;

export const foleyApi = {
  /** What can be done with this clip, and the cue sheet of a sounded one. */
  options: (id: string, o?: CallOptions) => get<FoleyOptions>(path(FOLEY_ROUTES.options, { id }), o),
  /** Look at the clip and propose a cue sheet; `refresh` looks again instead of answering from the kept one. */
  propose: (id: string, refresh = false, o?: CallOptions) => post<FoleyProposal>(path(FOLEY_ROUTES.cues, { id }), refresh ? { refresh: true } : {}, o),
  /** Make the ticked cues and mix them under the clip: a new video job (202). */
  make: (id: string, body: FoleyRequest, o?: CallOptions) => post<JobCreated>(path(FOLEY_ROUTES.options, { id }), body, o),
};

export const LYRIC_VIDEO_ROUTES = {
  options: '/v1/music/:id/lyric-video',
  lines: '/v1/music/:id/lyric-video/lines',
} as const;

export const lyricVideoApi = {
  /** What the song can become, and its timed lines for the preview. */
  options: (id: string, o?: CallOptions) => get<LyricVideoOptions>(path(LYRIC_VIDEO_ROUTES.options, { id }), o),
  /** Listen to a song that has no timed lines yet; answers like `options`. */
  listen: (id: string, o?: CallOptions) => post<LyricVideoOptions>(path(LYRIC_VIDEO_ROUTES.lines, { id }), {}, o),
  /** Render: a new video job (202). */
  render: (id: string, body: LyricVideoRequest, o?: CallOptions) => post<JobCreated>(path(LYRIC_VIDEO_ROUTES.options, { id }), body, o),
};
