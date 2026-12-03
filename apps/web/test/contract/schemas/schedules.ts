/**
 * Zod mirrors of the answer shapes of the schedules contract (`packages/shared/src/schedules.ts`), which shared only
 * has as interfaces, each tied to its interface with `mirror<T>()`. Request shapes and the trigger, task, policies
 * and notify blocks reuse the shared schemas themselves.
 */
import { PERMISSION_MODES, SCHEDULE_AGENT_MODES, SCHEDULE_NOTIFY_ON, SCHEDULE_RUN_STATUSES, SchedulePoliciesSchema, ScheduleTaskSchema, ScheduleTriggerSchema } from '@moonpie/shared';
import type {
  Schedule, ScheduleLastRun, ScheduleList, ScheduleNotification, ScheduleNotificationList, SchedulePreview, SchedulePreviewTime, ScheduleRun, ScheduleRunList, ScheduleStreamEvent,
  SchedulesInfo,
} from '@moonpie/shared';
import { z } from 'zod';
import { mirror } from '../harness';
import { AgentUsageSchema } from './agents';

const seconds = z.number().positive();
const count = z.number().int().min(0);
const status = z.enum(SCHEDULE_RUN_STATUSES);
const localText = z.string().regex(/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2})?)?$/);

export const SchedulesInfoSchema = mirror<SchedulesInfo>()(
  z.strictObject({
    enabled: z.boolean(),
    server_timezone: z.string().min(1),
    limits: z.strictObject({ max_schedules: count, min_interval_s: z.number().int().min(1), max_concurrent_runs: z.number().int().min(1), max_preview: z.number().int().min(1) }),
    owned: count,
    modes: z.array(z.enum(SCHEDULE_AGENT_MODES)).min(1),
    max_mode: z.enum(PERMISSION_MODES),
    mail_configured: z.boolean(),
    runner: z.enum(['leader', 'standby', 'off']),
  }),
);

export const ScheduleLastRunSchema = mirror<ScheduleLastRun>()(z.strictObject({ id: z.string().min(1), status, finished_at: seconds.nullable(), error: z.string().nullable() }));

// The task and policies come back with their defaults filled in: the output of the shared schemas, strictly.
const TaskOutSchema = ScheduleTaskSchema.strict();
const PoliciesOutSchema = SchedulePoliciesSchema.strict();

export const ScheduleSchema = mirror<Schedule>()(
  z.strictObject({
    id: z.string().min(1),
    name: z.string().min(1),
    description: z.string(),
    owner: z.string().regex(/^(key|user):.+$/),
    enabled: z.boolean(),
    status: z.enum(['active', 'paused', 'completed']),
    timezone: z.string().min(1),
    trigger: ScheduleTriggerSchema,
    window: z.strictObject({ start: localText.nullable(), end: localText.nullable() }),
    max_runs: z.number().int().min(1).nullable(),
    jitter_s: count,
    task: TaskOutSchema,
    policies: PoliciesOutSchema,
    notify: z.strictObject({
      on: z.enum(SCHEDULE_NOTIFY_ON), in_app: z.boolean(), email: z.boolean(), webhook: z.strictObject({ url: z.string().url(), has_secret: z.boolean() }).nullable(),
    }),
    summary: z.string().min(1),
    next_run_at: seconds.nullable(),
    next_fire_at: seconds.nullable(),
    run_count: count,
    failure_streak: count,
    last_run: ScheduleLastRunSchema.nullable(),
    active_runs: count,
    session_id: z.string().nullable(),
    created_at: seconds,
    updated_at: seconds,
  }),
);

export const ScheduleListSchema = mirror<ScheduleList>()(z.strictObject({ schedules: z.array(ScheduleSchema) }));

export const ScheduleRunSchema = mirror<ScheduleRun>()(
  z.strictObject({
    id: z.string().min(1),
    schedule_id: z.string().min(1),
    reason: z.enum(['scheduled', 'manual', 'missed', 'retry']),
    scheduled_for: seconds.nullable(),
    attempt: z.number().int().min(1),
    status,
    queued_at: seconds,
    not_before: seconds.nullable(),
    started_at: seconds.nullable(),
    finished_at: seconds.nullable(),
    session_id: z.string().nullable(),
    project_id: z.string().nullable(),
    session_ids: z.array(z.string()),
    usage: AgentUsageSchema.nullable(),
    turns: count,
    final_text: z.string().max(8000),
    error: z.string().nullable(),
    notifications: z.record(z.string(), z.string().regex(/^(sent|failed: .+|skipped: .+)$/)),
    links: z.strictObject({ session: z.string().startsWith('/agents/sessions/').nullable(), run: z.string().startsWith('/agents/schedules/') }),
  }),
);

export const ScheduleRunListSchema = mirror<ScheduleRunList>()(z.strictObject({ runs: z.array(ScheduleRunSchema), next_before: seconds.nullable() }));

export const SchedulePreviewTimeSchema = mirror<SchedulePreviewTime>()(
  z.strictObject({ at: seconds, fires_at: seconds, local: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/), label: z.string().min(1) }),
);
export const SchedulePreviewOutSchema = mirror<SchedulePreview>()(
  z.strictObject({ timezone: z.string().min(1), description: z.string().min(1), times: z.array(SchedulePreviewTimeSchema), issues: z.array(z.string()), min_gap_s: z.number().nullable() }),
);

export const ScheduleNotificationSchema = mirror<ScheduleNotification>()(
  z.strictObject({
    id: z.string().min(1), schedule_id: z.string().min(1), run_id: z.string().nullable(), level: z.enum(['success', 'failure', 'info']), title: z.string().min(1), body: z.string(),
    link: z.string().startsWith('/'), created_at: seconds, read_at: seconds.nullable(),
  }),
);
export const ScheduleNotificationListSchema = mirror<ScheduleNotificationList>()(z.strictObject({ notifications: z.array(ScheduleNotificationSchema), unread: count }));

export const ScheduleStreamEventSchema = mirror<ScheduleStreamEvent>()(
  z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('hello'), time: seconds }),
    z.strictObject({ kind: z.literal('schedule'), schedule: ScheduleSchema }),
    z.strictObject({ kind: z.literal('schedule_deleted'), id: z.string().min(1) }),
    z.strictObject({ kind: z.literal('run'), run: ScheduleRunSchema }),
    z.strictObject({ kind: z.literal('notification'), notification: ScheduleNotificationSchema }),
  ]),
);

export const DeletedSchema = z.strictObject({ deleted: z.literal(true) });
