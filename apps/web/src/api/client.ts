/**
 * The typed client: one function per route the web UI calls. Paths come from `ROUTES` of `@moonpie/shared` and every
 * request and response shape is a shared type, so this file cannot drift from the server (or from the mock, which is
 * checked against the same schemas in `test/contract`).
 */
import { agents, fleets, projects, sessions } from './endpoints/agents';
import { audit, auth, keys, llm, mail, modelDownloads, registry, services, settings, setup, system, tunnel } from './endpoints/admin';
import { jobs, studio } from './endpoints/jobs';
import { assets3d } from './endpoints/assets3d';
import { sweeps } from './endpoints/sweeps';
import { library } from './endpoints/library';
import { media } from './endpoints/media';
import { chat, models } from './endpoints/llm';
import { monitor } from './endpoints/monitor';
import { hardware, pool } from './endpoints/pool';
import { oven } from './endpoints/oven';
import { poolScenes } from './endpoints/pool-scenes';
import { preload } from './endpoints/preload';
import { thermal } from './endpoints/thermal';
import { schedules } from './endpoints/schedules';
import { channels } from './endpoints/channels';
import { adminQueue } from './endpoints/admin-queue';
import { logs } from './endpoints/logs';
import { installHealth } from './endpoints/install-health';
import { backups } from './endpoints/backups';
import { training } from './endpoints/training';
import { watchdog } from './endpoints/watchdog';
import { avatarStudio } from './endpoints/avatar-studio';
import { recast } from './endpoints/recast';
import { render } from './endpoints/render';

export type { CallOptions } from './endpoints/core';
export type { AuditPage, AuditQuery, ModelCheck, ModelDownloadEvent, RestoreStatus } from './endpoints/admin';
export type { ImageDeriveRequest, JobsQuery, MusicAlbum, MusicCoverAnswer, MusicCoverDraft, RerunRequest } from './endpoints/jobs';
export type { ExportAnswer, PreviewAnswer } from './endpoints/assets3d';
export type { HubSearchQuery } from './endpoints/library';
export type { BulkDeleteResult, BulkUpdate, Collection, CollectionColor, CollectionIcon, LibraryJob, LibraryPage, LibraryQuery, LibrarySummary } from './endpoints/media';
export { BULK_MAX, COLLECTION_COLORS, COLLECTION_ICONS } from './endpoints/media';
export type { MonitorStreamEvent, RequestsQuery, SeriesQuery } from './endpoints/monitor';
export type { HardwareGpu, HardwareModel, HardwareView, PoolEvent, PoolModelPatch } from './endpoints/pool';
export type { AdminQueueEvent } from './endpoints/admin-queue';
export type { LogSearchQuery, LogTailQuery } from './endpoints/logs';
export type { WatchdogIncidentsQuery, WatchdogPushInfo, WatchdogTestChannel } from './endpoints/watchdog';
export type { AvatarProfilePatch } from './endpoints/avatar-studio';
export type { RecastUpload } from './endpoints/recast';
export type { DatasetRowsPage, TrainingEstimateRequest, TrainingResumePatch, TrainingSampleRequest, TrainingSampleResult } from './endpoints/training';

export const api = {
  auth, setup, models, registry, modelDownloads, library, llm, chat, keys, pool, hardware, jobs, studio, monitor, agents, projects, sessions, fleets, settings, tunnel, services, audit, system, mail, schedules, preload, channels, thermal, adminQueue, sweeps, poolScenes, logs, installHealth, backups,
  /** The 3D workbench: preview, export, parts. */
  assets3d,
  /** The media library and the bulk job actions (docs/LIBRARY.md). */
  media,
  /** The Training studio (`/v1/training/*`): datasets, runs, metrics, exports. */
  training,
  /** The health watchdog: checks, incidents, mutes and notifications (docs/WATCHDOG.md). */
  watchdog,
  /** The Avatar studio (`/v1/avatars/profiles*`, `/v1/avatars/videos*`): profiles, training, talking videos. */
  avatarStudio,
  /** Oven Window (`/oven`): the wall view of what the GPUs are baking. */
  oven,
  /** Recast (`/v1/videos/recast`): a video made again with another character (docs/RECAST.md). */
  recast,
  /** Render (`/v1/renders`): Blender + Cycles on one or more GPUs (docs/RENDER.md). */
  render,
};
export type Api = typeof api;
