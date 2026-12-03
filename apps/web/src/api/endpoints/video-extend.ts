/**
 * "Extend this clip" and "join clips" of the Video studio (server: `generators/video-extend.ts`, docs/VIDEO-EXTEND.md).
 * Paths start with `/v1/`, so the focused studio entry moves them under `/api/studio` like the rest of `jobs.ts`.
 */
import type { JobCreated, JobView, VideoExtendRequest, VideoJoinRequest, VideoSequence } from '@moonpie/shared';
import { get, path, post } from './core';
import type { CallOptions } from './core';

export const VIDEO_EXTEND_ROUTES = {
  extend: '/v1/jobs/:id/extend',
  join: '/v1/videos/join',
  sequence: '/v1/jobs/:id/sequence',
} as const;

export const videoExtend = {
  /** One to four new clips that start where this one ends (202, like every create). */
  extend: (id: string, body: VideoExtendRequest, o?: CallOptions) => post<JobCreated>(path(VIDEO_EXTEND_ROUTES.extend, { id }), body, o),
  /** One new, already finished video made of the clips given, in order (201). */
  join: (body: VideoJoinRequest, o?: CallOptions) => post<JobView>(VIDEO_EXTEND_ROUTES.join, body, o),
  /** The run of clips this one belongs to. */
  sequence: (id: string, o?: CallOptions) => get<VideoSequence>(path(VIDEO_EXTEND_ROUTES.sequence, { id }), o),
};
