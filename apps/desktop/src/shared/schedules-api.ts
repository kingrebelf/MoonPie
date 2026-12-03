/**
 * IPC channels of scheduled agent tasks (spread into the contract in ./api.ts). Every call names a target: the
 * schedules of this app (`local`: run here, in "This computer" or SSH environments, only while the app is open) or
 * those of a server (`server`: `/api/schedules*`, run by the server whether or not this app is open).
 *
 * The request and answer shapes are the server's (`@moonpie/shared` schedules.ts), so the same editor state turns
 * into the same create / update body for both.
 */
import { z } from 'zod';
import {
  ScheduleCreateSchema, ScheduleNotificationsReadSchema, SchedulePreviewSchema, ScheduleUpdateSchema,
  type Schedule, type ScheduleNotificationList, type ScheduleNotificationsReadResult, type SchedulePreview, type ScheduleRun, type ScheduleRunList, type SchedulesInfo,
} from '@moonpie/shared';
import type { EnvSpec } from './types.js';

const id = z.string().min(1).max(200);
const absPath = z.string().min(1).max(4096);

export const ScheduleTargetSchema = z.discriminatedUnion('where', [
  z.object({ where: z.literal('local') }),
  z.object({ where: z.literal('server'), serverId: id }),
]);
export type ScheduleTarget = z.infer<typeof ScheduleTargetSchema>;

/** Local schedules run in "This computer" or an SSH host; server projects go through the server's own schedules. */
export const LocalScheduleEnvSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('local'), cwd: absPath }),
  z.object({ kind: z.literal('ssh'), hostId: id, cwd: absPath }),
]);
export type LocalScheduleEnv = z.infer<typeof LocalScheduleEnvSchema>;

/** Where a local schedule runs, and which server's models it uses. */
export interface LocalPlace {
  env: Extract<EnvSpec, { kind: 'local' | 'ssh' }>;
  envLabel: string;
  /** Server profile whose models the agent uses (null = the active one at run time). */
  serverId: string | null;
}

/** A schedule as the app shows it: the server's shape, plus where it runs for a local one. */
export type DesktopSchedule = Schedule & { local?: LocalPlace };

/** What changed, so an open Schedules screen refreshes. */
export interface SchedulesChange {
  scheduleId?: string;
  runId?: string;
}

interface ChannelDef<S extends z.ZodType, R> {
  schema: S;
  readonly __res?: R;
}
function ch<R>() {
  return <S extends z.ZodType>(schema: S): ChannelDef<S, R> => ({ schema });
}

const target = { target: ScheduleTargetSchema };

export const scheduleChannels = {
  'schedules.info': ch<SchedulesInfo>()(z.object(target)),
  'schedules.list': ch<{ schedules: DesktopSchedule[] }>()(z.object(target)),
  /** Tool names a schedule may limit itself to, and the project templates of a server (empty for local). */
  'schedules.tools': ch<{ tools: string[]; templates: { id: string; name: string }[] }>()(z.object(target)),
  'schedules.get': ch<DesktopSchedule>()(z.object({ ...target, id })),
  /** `env` and `serverId` are for local schedules (and required there); `confirmBypass` for a local one in bypass mode. */
  'schedules.create': ch<DesktopSchedule>()(
    z.object({ ...target, schedule: ScheduleCreateSchema, env: LocalScheduleEnvSchema.optional(), serverId: id.nullable().optional(), confirmBypass: z.boolean().optional() }),
  ),
  'schedules.update': ch<DesktopSchedule>()(
    z.object({ ...target, id, patch: ScheduleUpdateSchema, env: LocalScheduleEnvSchema.optional(), serverId: id.nullable().optional(), confirmBypass: z.boolean().optional() }),
  ),
  'schedules.remove': ch<void>()(z.object({ ...target, id })),
  'schedules.pause': ch<DesktopSchedule>()(z.object({ ...target, id })),
  'schedules.resume': ch<DesktopSchedule>()(z.object({ ...target, id })),
  'schedules.runNow': ch<ScheduleRun>()(z.object({ ...target, id })),
  'schedules.preview': ch<SchedulePreview>()(z.object({ ...target, request: SchedulePreviewSchema })),
  'schedules.runs': ch<ScheduleRunList>()(z.object({ ...target, id, limit: z.number().int().min(1).max(200).optional(), before: z.number().optional() })),
  'schedules.run': ch<ScheduleRun>()(z.object({ ...target, id, runId: id })),
  'schedules.deleteRun': ch<void>()(z.object({ ...target, id, runId: id })),
  'schedules.cancelRun': ch<ScheduleRun>()(z.object({ ...target, id, runId: id })),
  'schedules.notifications': ch<ScheduleNotificationList>()(z.object(target)),
  'schedules.markRead': ch<ScheduleNotificationsReadResult>()(z.object({ ...target, ids: ScheduleNotificationsReadSchema.shape.ids })),
  /**
   * Open a run's session in the Sessions screen: a local run's session is already there; a server run's session is
   * followed like any other server session (registered once). Returns the app's session id.
   */
  'schedules.openSession': ch<{ sessionId: string }>()(
    z.object({ ...target, sessionId: id, projectId: id.nullable().optional(), title: z.string().max(200).optional() }),
  ),
  /**
   * Follow one server's schedule events while its Schedules screen is open (`null` stops). Changes arrive as
   * `schedules.changed` app events with the `serverId`; `schedules.stream` says whether the stream is up, so the
   * screen polls only while it is not.
   */
  'schedules.watch': ch<void>()(z.object({ serverId: id.nullable() })),
} as const;

export type ScheduleChannel = keyof typeof scheduleChannels;
